import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, it } from 'node:test'
import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import api, { SOCKET_ID_HEADER } from '../lib/api'
import { clearAuthToken, setAuthToken } from '../hooks/useAuth'
import { getActiveSocketId } from '../hooks/useSocket'
import { clearToasts, getToastsSnapshot } from '../components/ui/use-toast'

const requireModule = createRequire(__filename)
const routerModule = requireModule('next/router')
const socketIoModule = requireModule('socket.io-client')

import Orders from '../pages/orders'
import Inventory from '../pages/inventory'

type SocketCallback = (...args: unknown[]) => void

interface FakeSocket {
  id: string | undefined
  connected: boolean
  listeners: Record<string, SocketCallback[]>
  on: (event: string, cb: SocketCallback) => void
  disconnect: () => void
  emitServerEvent: (event: string, payload?: unknown) => void
}

function makeValidJwt(sub = 'barista@coffee.test'): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' })
  ).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      sub,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  ).toString('base64url')
  return `${header}.${payload}.sig`
}

function createMemoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, val: string) => {
      store.set(key, String(val))
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
    clear: () => {
      store.clear()
    },
  }
}

async function flushPromises() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
  }
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined
  const withGetter = headers as { get?: (key: string) => unknown }
  if (typeof withGetter.get === 'function') {
    const val = withGetter.get(name)
    if (typeof val === 'string') return val
  }
  const record = headers as Record<string, unknown>
  const direct = record[name] ?? record[name.toLowerCase()]
  return typeof direct === 'string' ? direct : undefined
}

describe('View-scoped sockets and X-Socket-Id header wiring', () => {
  let prevUseRouter: unknown
  let prevIo: unknown
  let prevAdapter: unknown
  let prevWindow: unknown
  let prevLocalStorage: unknown
  let hasPrevWindow = false
  let hasPrevLocalStorage = false

  let ioCalls: Array<{ origin: unknown; options: Record<string, unknown> }>
  let createdSockets: FakeSocket[]
  let nextConnectedState: { connected: boolean; id?: string }

  beforeEach(() => {
    ;(
      globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
    prevUseRouter = routerModule.useRouter
    prevIo = socketIoModule.io
    prevAdapter = api.defaults.adapter

    hasPrevWindow = 'window' in globalThis
    prevWindow = (globalThis as Record<string, unknown>).window
    hasPrevLocalStorage = 'localStorage' in globalThis
    prevLocalStorage = (globalThis as Record<string, unknown>).localStorage

    const storage = createMemoryStorage()
    storage.setItem('token', makeValidJwt())
    ;(globalThis as Record<string, unknown>).localStorage = storage
    ;(globalThis as Record<string, unknown>).window = { localStorage: storage }

    routerModule.useRouter = () => ({
      pathname: '/orders',
      push: () => Promise.resolve(true),
    })

    ioCalls = []
    createdSockets = []
    nextConnectedState = { connected: true, id: 'sid-orders-live-1' }

    socketIoModule.io = (
      origin: unknown,
      options: Record<string, unknown>
    ): FakeSocket => {
      ioCalls.push({ origin, options })
      const listeners: Record<string, SocketCallback[]> = {}
      const sock: FakeSocket = {
        id: nextConnectedState.id,
        connected: nextConnectedState.connected,
        listeners,
        on(event: string, cb: SocketCallback) {
          listeners[event] = listeners[event] || []
          listeners[event].push(cb)
        },
        disconnect() {
          sock.connected = false
          sock.id = undefined
        },
        emitServerEvent(event: string, payload?: unknown) {
          for (const cb of listeners[event] || []) {
            cb(payload)
          }
        },
      }
      createdSockets.push(sock)
      return sock
    }

    clearToasts()
  })

  afterEach(() => {
    clearToasts()
    routerModule.useRouter = prevUseRouter
    socketIoModule.io = prevIo
    api.defaults.adapter = prevAdapter as typeof api.defaults.adapter

    if (hasPrevWindow) {
      ;(globalThis as Record<string, unknown>).window = prevWindow
    } else {
      delete (globalThis as Record<string, unknown>).window
    }
    if (hasPrevLocalStorage) {
      ;(globalThis as Record<string, unknown>).localStorage = prevLocalStorage
    } else {
      delete (globalThis as Record<string, unknown>).localStorage
    }
  })

  it('connects Orders with orders view, attaches X-Socket-Id when connected, omits when offline, and preserves peer New Order toasts', async () => {
    const capturedHeaders: Array<{
      url?: string
      method?: string
      socketId?: string
      auth?: string
    }> = []

    api.defaults.adapter = async (config) => {
      const cleanPath = (config.url ?? '').replace(/\?.*$/, '')
      capturedHeaders.push({
        url: cleanPath,
        method: config.method,
        socketId: readHeader(config.headers, SOCKET_ID_HEADER),
        auth: readHeader(config.headers, 'Authorization'),
      })

      if (cleanPath.endsWith('/orders') && config.method === 'get') {
        return {
          data: [],
          status: 200,
          statusText: 'OK',
          headers: { 'x-has-more': 'false' },
          config,
        }
      }
      if (cleanPath.endsWith('/inventory') && config.method === 'get') {
        return {
          data: [{ id: 1, name: 'Espresso', price: 3.5, stock: 10 }],
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        }
      }
      if (cleanPath.endsWith('/orders') && config.method === 'post') {
        return {
          data: {
            id: 201,
            status: 'pending',
            created_at: '2026-12-07T12:00:00Z',
            items: [
              {
                id: 1,
                product_id: 1,
                quantity: 1,
                product: { id: 1, name: 'Espresso', price: 3.5, stock: 9 },
              },
            ],
          },
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        }
      }
      return {
        data: [],
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      }
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Orders />)
      await flushPromises()
    })

    const expectedToken = (
      (globalThis as Record<string, unknown>).localStorage as {
        getItem: (k: string) => string | null
      }
    ).getItem('token')
    assert.equal(ioCalls.length, 1)
    assert.deepEqual(ioCalls[0].options, {
      path: '/ws/socket.io',
      auth: { token: expectedToken, view: 'orders' },
      query: { view: 'orders' },
    })
    assert.equal(getActiveSocketId(), 'sid-orders-live-1')

    // Submit an order while connected -> X-Socket-Id header is attached
    const qtyInputs = renderer.root.findAll(
      (n) => n.type === 'input' && n.props.type === 'number'
    )
    assert.equal(qtyInputs.length, 1)
    await act(async () => {
      qtyInputs[0].props.onChange({ target: { value: '1' } })
    })

    const createBtn = renderer.root
      .findAllByType('button')
      .find((b) => b.children.join('').trim() === 'Create Order')
    assert.ok(createBtn)

    capturedHeaders.length = 0
    clearToasts()
    await act(async () => {
      await createBtn.props.onClick()
      await flushPromises()
    })

    const postCall = capturedHeaders.find(
      (c) => c.url?.endsWith('/orders') && c.method === 'post'
    )
    assert.ok(postCall)
    assert.equal(postCall.socketId, 'sid-orders-live-1')
    assert.ok(postCall.auth?.startsWith('Bearer '))

    // Server suppresses self-echo via skip_sid, so an immediate peer new_order event still triggers toast
    clearToasts()
    await act(async () => {
      createdSockets[0].emitServerEvent('new_order', {
        id: 202,
        status: 'pending',
        created_at: '2026-12-07T12:00:01Z',
      })
      await flushPromises()
    })
    assert.ok(getToastsSnapshot().some((t) => t.title === 'New Order'))

    // Simulate going offline -> X-Socket-Id falls back cleanly to omitted
    createdSockets[0].connected = false
    createdSockets[0].id = undefined
    assert.equal(getActiveSocketId(), null)

    capturedHeaders.length = 0
    await act(async () => {
      await api.get('/inventory')
    })
    assert.equal(capturedHeaders[0].socketId, undefined)

    await act(async () => {
      renderer.unmount()
    })
    assert.equal(getActiveSocketId(), null)
  })

  it('connects Inventory with inventory view without modifying transport options', async () => {
    nextConnectedState = { connected: true, id: 'sid-inv-live-2' }
    api.defaults.adapter = async (config) => ({
      data: [],
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    })

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Inventory />)
      await flushPromises()
    })

    const expectedToken = (
      (globalThis as Record<string, unknown>).localStorage as {
        getItem: (k: string) => string | null
      }
    ).getItem('token')
    assert.equal(ioCalls.length, 1)
    assert.deepEqual(ioCalls[0].options, {
      path: '/ws/socket.io',
      auth: { token: expectedToken, view: 'inventory' },
      query: { view: 'inventory' },
    })
    assert.equal('transports' in ioCalls[0].options, false)
    assert.equal(getActiveSocketId(), 'sid-inv-live-2')

    await act(async () => {
      renderer.unmount()
    })
    assert.equal(getActiveSocketId(), null)
  })

  it('skips socket connection when token is missing or expired and reconnects/disconnects when token changes or clears', async () => {
    api.defaults.adapter = async (config) => ({
      data: [],
      status: 200,
      statusText: 'OK',
      headers: { 'x-has-more': 'false' },
      config,
    })

    // Missing token -> zero socket connections
    clearAuthToken()
    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Orders />)
      await flushPromises()
    })
    assert.equal(ioCalls.length, 0)

    // Setting a valid token connects immediately with the bearer token in auth
    const firstToken = makeValidJwt('alice@coffee.test')
    nextConnectedState = { connected: true, id: 'sid-alice-1' }
    await act(async () => {
      setAuthToken(firstToken)
      await flushPromises()
    })
    assert.equal(ioCalls.length, 1)
    assert.deepEqual(ioCalls[0].options, {
      path: '/ws/socket.io',
      auth: { token: firstToken, view: 'orders' },
      query: { view: 'orders' },
    })
    assert.equal(createdSockets[0].connected, true)

    // Switching token disconnects the previous socket and reconnects with the new token
    const secondToken = makeValidJwt('bob@coffee.test')
    nextConnectedState = { connected: true, id: 'sid-bob-2' }
    await act(async () => {
      setAuthToken(secondToken)
      await flushPromises()
    })
    assert.equal(createdSockets[0].connected, false)
    assert.equal(ioCalls.length, 2)
    assert.deepEqual(ioCalls[1].options, {
      path: '/ws/socket.io',
      auth: { token: secondToken, view: 'orders' },
      query: { view: 'orders' },
    })
    assert.equal(createdSockets[1].connected, true)

    // Clearing token disconnects active socket without reconnecting
    await act(async () => {
      clearAuthToken()
      await flushPromises()
    })
    assert.equal(createdSockets[1].connected, false)
    assert.equal(ioCalls.length, 2)
    assert.equal(getActiveSocketId(), null)

    await act(async () => {
      renderer.unmount()
    })
  })
})
