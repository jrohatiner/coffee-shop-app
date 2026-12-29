import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import TestRenderer, { act } from 'react-test-renderer'
import type { Router } from 'next/router'

type FakeRouter = {
  pathname: string
  asPath: string
  query: Record<string, string>
  push: (url: string) => Promise<boolean>
}

const mockUseRouter = jest.fn<FakeRouter, []>()
jest.mock('next/router', () => ({
  useRouter: () => mockUseRouter(),
}))

const mockIo = jest.fn()
jest.mock('socket.io-client', () => ({
  io: (...args: unknown[]) => mockIo(...args),
}))

import api, { SOCKET_ID_HEADER } from '../lib/api'
import { clearAuthToken, setAuthToken } from '../hooks/useAuth'
import {
  getActiveSocketId,
  SHARED_SOCKET_RECONNECTION_OPTIONS,
  SocketProvider,
} from '../hooks/useSocket'
import { clearToasts, getToastsSnapshot } from '../components/ui/use-toast'
import App, { PageWithTitle } from '../pages/_app'
import Dashboard from '../pages/dashboard'
import Inventory from '../pages/inventory'
import Login from '../pages/login'
import Orders from '../pages/orders'

type SocketCallback = (...args: unknown[]) => void

interface FakeSocket {
  id: string | undefined
  connected: boolean
  disconnectCount: number
  listeners: Record<string, SocketCallback[]>
  on: (event: string, cb: SocketCallback) => void
  off?: (event: string, cb: SocketCallback) => void
  disconnect: () => void
  emitServerEvent: (event: string, payload?: unknown) => void
  listenerCount: (event: string) => number
}

import {
  createMemoryStorage,
  createTestJwt,
  flushPromises,
  getText,
  readHeader,
} from './test-helpers'

const StaticRouteStub: PageWithTitle = () =>
  React.createElement('div', null, 'OK')

describe('Shared authenticated SocketProvider across route transitions', () => {
  let prevAdapter: typeof api.defaults.adapter
  let prevWindow: unknown
  let prevSelf: unknown
  let prevLocalStorage: unknown
  let hasPrevWindow = false
  let hasPrevSelf = false
  let hasPrevLocalStorage = false

  let currentRouter: FakeRouter
  let pushedRoutes: string[]
  let storage: ReturnType<typeof createMemoryStorage>
  let storageListeners: Set<
    (event: { key?: string; newValue?: string | null }) => void
  >
  let ioCalls: Array<{ origin: unknown; options: Record<string, unknown> }>
  let createdSockets: FakeSocket[]
  let includeOffMethod: boolean
  let capturedSocketHeaders: Array<{ url: string; socketId?: string }>

  beforeEach(() => {
    const globals = globalThis as Record<string, unknown>
    globals.IS_REACT_ACT_ENVIRONMENT = true

    prevAdapter = api.defaults.adapter

    hasPrevWindow = 'window' in globals
    prevWindow = globals.window
    hasPrevSelf = 'self' in globals
    prevSelf = globals.self
    hasPrevLocalStorage = 'localStorage' in globals
    prevLocalStorage = globals.localStorage

    storage = createMemoryStorage()
    storageListeners = new Set()
    const mockWin = {
      localStorage: storage,
      setTimeout,
      clearTimeout,
      addEventListener: (
        type: string,
        cb: (event: { key?: string; newValue?: string | null }) => void
      ) => {
        if (type === 'storage') storageListeners.add(cb)
      },
      removeEventListener: (
        type: string,
        cb: (event: { key?: string; newValue?: string | null }) => void
      ) => {
        if (type === 'storage') storageListeners.delete(cb)
      },
    }
    globals.localStorage = storage
    globals.window = mockWin
    globals.self = mockWin

    pushedRoutes = []
    currentRouter = {
      pathname: '/orders',
      asPath: '/orders',
      query: {},
      push: (url: string) => {
        pushedRoutes.push(url)
        currentRouter = {
          ...currentRouter,
          pathname: url,
          asPath: url,
        }
        return Promise.resolve(true)
      },
    }
    mockUseRouter.mockImplementation(() => currentRouter)

    ioCalls = []
    createdSockets = []
    includeOffMethod = true

    mockIo.mockImplementation(
      (origin: unknown, options: Record<string, unknown>): FakeSocket => {
        ioCalls.push({ origin, options })
        const socketIndex = createdSockets.length + 1
        const listeners: Record<string, SocketCallback[]> = {}
        const sock: FakeSocket = {
          id: `sid-shared-${socketIndex}`,
          connected: true,
          disconnectCount: 0,
          listeners,
          on(event: string, cb: SocketCallback) {
            listeners[event] = listeners[event] || []
            listeners[event].push(cb)
          },
          ...(includeOffMethod
            ? {
                off(event: string, cb: SocketCallback) {
                  const list = listeners[event]
                  if (!list) return
                  listeners[event] = list.filter((fn) => fn !== cb)
                },
              }
            : {}),
          disconnect() {
            sock.disconnectCount += 1
            sock.connected = false
            sock.id = undefined
          },
          emitServerEvent(event: string, payload?: unknown) {
            for (const cb of [...(listeners[event] || [])]) {
              cb(payload)
            }
          },
          listenerCount(event: string) {
            return (listeners[event] || []).length
          },
        }
        createdSockets.push(sock)
        return sock
      }
    )

    capturedSocketHeaders = []
    api.defaults.adapter = async (config) => {
      const cleanPath = (config.url ?? '').replace(/\?.*$/, '')
      capturedSocketHeaders.push({
        url: cleanPath,
        socketId: readHeader(config.headers, SOCKET_ID_HEADER),
      })

      if (cleanPath.endsWith('/dashboard/summary')) {
        return {
          data: { totalSales: 120.5, recentOrders: [] },
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        }
      }
      if (cleanPath.endsWith('/orders') || cleanPath.endsWith('/orders/')) {
        return {
          data: [
            {
              id: 101,
              status: 'pending',
              created_at: '2026-12-07T10:00:00Z',
            },
          ],
          status: 200,
          statusText: 'OK',
          headers: { 'x-has-more': 'false' },
          config,
        }
      }
      if (
        cleanPath.endsWith('/inventory') ||
        cleanPath.endsWith('/inventory/')
      ) {
        return {
          data: [{ id: 1, name: 'Espresso', price: 3.5, stock: 20 }],
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        }
      }
      if (cleanPath.endsWith('/auth/token')) {
        return {
          data: {
            access_token: createTestJwt({
              sub: 'relogin@coffee.test',
              expOffsetSeconds: 3600,
              is_manager: false,
              user_id: 9,
            }),
            token_type: 'bearer',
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

    clearToasts()
    clearAuthToken()
  })

  afterEach(() => {
    clearToasts()
    clearAuthToken()
    mockUseRouter.mockReset()
    mockIo.mockReset()
    api.defaults.adapter = prevAdapter

    const globals = globalThis as Record<string, unknown>
    if (hasPrevWindow) {
      globals.window = prevWindow
    } else {
      delete globals.window
    }
    if (hasPrevSelf) {
      globals.self = prevSelf
    } else {
      delete globals.self
    }
    if (hasPrevLocalStorage) {
      globals.localStorage = prevLocalStorage
    } else {
      delete globals.localStorage
    }
  })

  it('keeps 1 WebSocket-first session across /orders <-> /inventory <-> /dashboard transitions, disconnects on /reports, reconnects on return, and fires each toast once', async () => {
    const initialToken = createTestJwt({
      sub: 'manager@coffee.test',
      expOffsetSeconds: 3600,
      is_manager: true,
      user_id: 1,
    })
    storage.setItem('token', initialToken)

    const routeSteps: Array<{
      path: string
      Comp: PageWithTitle
      expectedIoCalls: number
      expectedActiveSid: string | null
    }> = [
      {
        path: '/orders',
        Comp: Orders,
        expectedIoCalls: 1,
        expectedActiveSid: 'sid-shared-1',
      },
      {
        path: '/inventory',
        Comp: Inventory,
        expectedIoCalls: 1,
        expectedActiveSid: 'sid-shared-1',
      },
      {
        path: '/dashboard',
        Comp: Dashboard,
        expectedIoCalls: 1,
        expectedActiveSid: 'sid-shared-1',
      },
      {
        path: '/reports',
        Comp: StaticRouteStub,
        expectedIoCalls: 1,
        expectedActiveSid: null,
      },
      {
        path: '/orders',
        Comp: Orders,
        expectedIoCalls: 2,
        expectedActiveSid: 'sid-shared-2',
      },
      {
        path: '/inventory',
        Comp: Inventory,
        expectedIoCalls: 2,
        expectedActiveSid: 'sid-shared-2',
      },
    ]

    currentRouter = {
      ...currentRouter,
      pathname: routeSteps[0].path,
      asPath: routeSteps[0].path,
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        <App
          Component={routeSteps[0].Comp}
          pageProps={{}}
          router={currentRouter as unknown as Router}
        />
      )
      await flushPromises()
    })

    assert.equal(ioCalls.length, 1)
    assert.deepEqual(ioCalls[0].options, {
      path: '/ws/socket.io',
      transports: ['websocket', 'polling'],
      tryAllTransports: true,
      ...SHARED_SOCKET_RECONNECTION_OPTIONS,
      auth: { token: initialToken },
    })
    const firstSocket = createdSockets[0]
    assert.equal(firstSocket.disconnectCount, 0)
    assert.equal(getActiveSocketId(), 'sid-shared-1')
    assert.equal(firstSocket.listenerCount('new_order'), 1)
    assert.equal(firstSocket.listenerCount('order_cancelled'), 1)
    assert.equal(firstSocket.listenerCount('stock_update'), 1)

    for (let idx = 1; idx < routeSteps.length; idx += 1) {
      const step = routeSteps[idx]
      currentRouter = {
        ...currentRouter,
        pathname: step.path,
        asPath: step.path,
      }
      await act(async () => {
        renderer.update(
          <App
            Component={step.Comp}
            pageProps={{}}
            router={currentRouter as unknown as Router}
          />
        )
        await flushPromises()
      })

      assert.equal(
        ioCalls.length,
        step.expectedIoCalls,
        `Unexpected io() count at step ${idx + 1} (${step.path})`
      )
      assert.equal(getActiveSocketId(), step.expectedActiveSid)

      const currentSocket = createdSockets[createdSockets.length - 1]
      if (step.path === '/reports') {
        assert.equal(firstSocket.disconnectCount, 1)
        assert.equal(firstSocket.connected, false)
        assert.equal(firstSocket.listenerCount('new_order'), 0)
        assert.equal(firstSocket.listenerCount('order_cancelled'), 0)
        assert.equal(firstSocket.listenerCount('stock_update'), 0)

        capturedSocketHeaders.length = 0
        await act(async () => {
          await api.get('/reports/daily')
        })
        assert.equal(capturedSocketHeaders[0]?.socketId, undefined)
      } else if (step.path === '/dashboard') {
        assert.equal(currentSocket.disconnectCount, 0)
        assert.equal(currentSocket.listenerCount('new_order'), 1)
        assert.equal(currentSocket.listenerCount('order_updated'), 1)
        assert.equal(currentSocket.listenerCount('order_cancelled'), 1)
        assert.equal(currentSocket.listenerCount('stock_update'), 0)
      } else if (step.path === '/orders') {
        assert.equal(currentSocket.disconnectCount, 0)
        assert.equal(currentSocket.listenerCount('new_order'), 1)
        assert.equal(currentSocket.listenerCount('order_cancelled'), 1)
        assert.equal(currentSocket.listenerCount('stock_update'), 1)

        clearToasts()
        await act(async () => {
          currentSocket.emitServerEvent('new_order', {
            id: 500 + idx,
            status: 'pending',
            created_at: '2026-12-07T12:00:00Z',
          })
          currentSocket.emitServerEvent('order_cancelled', {
            id: 101,
            order_id: 101,
            status: 'cancelled',
            created_at: '2026-12-07T10:00:00Z',
          })
          await flushPromises()
        })

        const titles = getToastsSnapshot().map((t) => t.title)
        assert.equal(
          titles.filter((t) => t === 'New Order').length,
          1,
          'Expected exactly 1 New Order toast after remounting Orders'
        )
        assert.equal(
          titles.filter((t) => t === 'Order cancelled').length,
          1,
          'Expected exactly 1 Order cancelled toast after remounting Orders'
        )
      } else if (step.path === '/inventory') {
        assert.equal(currentSocket.disconnectCount, 0)
        assert.equal(currentSocket.listenerCount('new_order'), 0)
        assert.equal(currentSocket.listenerCount('order_cancelled'), 0)
        assert.equal(currentSocket.listenerCount('stock_update'), 1)

        clearToasts()
        await act(async () => {
          currentSocket.emitServerEvent('stock_update', {
            updated: [{ id: 1, name: 'Espresso', price: 3.5, stock: 15 }],
            deleted_ids: [],
          })
          await flushPromises()
        })

        const titles = getToastsSnapshot().map((t) => t.title)
        assert.equal(
          titles.filter((t) => t === 'Inventory Changed').length,
          1,
          'Expected exactly 1 Inventory Changed toast after remounting Inventory'
        )
      }
    }

    // Subsequent REST calls on realtime route carry the shared X-Socket-Id header
    capturedSocketHeaders.length = 0
    await act(async () => {
      await api.get('/inventory/')
    })
    assert.equal(capturedSocketHeaders[0]?.socketId, 'sid-shared-2')

    const secondSocket = createdSockets[1]
    await act(async () => {
      renderer.unmount()
    })
    assert.equal(secondSocket.disconnectCount, 1)
    assert.equal(getActiveSocketId(), null)
    assert.equal(secondSocket.listenerCount('connect'), 0)
    assert.equal(secondSocket.listenerCount('disconnect'), 0)
    assert.equal(secondSocket.listenerCount('connect_error'), 0)
    assert.equal(secondSocket.listenerCount('reconnect_attempt'), 0)
    assert.equal(secondSocket.listenerCount('reconnect'), 0)
    assert.equal(secondSocket.listenerCount('reconnect_error'), 0)
    assert.equal(secondSocket.listenerCount('reconnect_failed'), 0)
  })

  it('opens zero Socket.IO connections on non-realtime routes (/, /login, /reports, /users)', async () => {
    storage.setItem(
      'token',
      createTestJwt({
        sub: 'manager@coffee.test',
        expOffsetSeconds: 3600,
        is_manager: true,
        user_id: 1,
      })
    )

    const nonRealtimeRoutes = ['/', '/login', '/reports', '/users']

    let renderer: TestRenderer.ReactTestRenderer | null = null
    for (const pathname of nonRealtimeRoutes) {
      currentRouter = {
        ...currentRouter,
        pathname,
        asPath: pathname,
      }
      await act(async () => {
        if (!renderer) {
          renderer = TestRenderer.create(
            <App
              Component={StaticRouteStub}
              pageProps={{}}
              router={currentRouter as unknown as Router}
            />
          )
        } else {
          renderer.update(
            <App
              Component={StaticRouteStub}
              pageProps={{}}
              router={currentRouter as unknown as Router}
            />
          )
        }
        await flushPromises()
      })

      assert.equal(
        ioCalls.length,
        0,
        `Expected 0 io() calls on non-realtime route ${pathname}`
      )
      assert.equal(getActiveSocketId(), null)
    }

    capturedSocketHeaders.length = 0
    await act(async () => {
      await api.get('/dashboard/summary')
    })
    assert.equal(capturedSocketHeaders[0]?.socketId, undefined)

    await act(async () => {
      renderer?.unmount()
    })
  })

  it('opens zero connections during SSR and initial hydration pass, disconnects immediately on Logout, cross-tab storage clear, and token expiry, and reconnects cleanly on next login', async () => {
    const globals = globalThis as Record<string, unknown>

    // 1. Server-side render opens 0 connections
    const savedWindow = globals.window
    const savedStorage = globals.localStorage
    delete globals.window
    delete globals.localStorage
    const ssrHtml = renderToString(
      <App
        Component={Orders}
        pageProps={{}}
        router={currentRouter as unknown as Router}
      />
    )
    assert.ok(ssrHtml.includes('<main id="main-content"'))
    assert.ok(!ssrHtml.includes('<nav'))
    assert.ok(!ssrHtml.includes('orders-heading'))
    assert.equal(ioCalls.length, 0)
    globals.window = savedWindow
    globals.localStorage = savedStorage

    // 2. Initial client hydration pass before passive effects opens 0 connections
    storage.setItem(
      'token',
      createTestJwt({
        sub: 'staff@coffee.test',
        expOffsetSeconds: 3600,
        is_manager: false,
        user_id: 2,
      })
    )
    currentRouter = {
      ...currentRouter,
      pathname: '/orders',
      asPath: '/orders',
    }
    const renderer = TestRenderer.create(
      <App
        Component={Orders}
        pageProps={{}}
        router={currentRouter as unknown as Router}
      />
    )
    try {
      assert.equal(ioCalls.length, 0)

      await act(async () => {
        renderer.update(
          <App
            Component={Orders}
            pageProps={{}}
            router={currentRouter as unknown as Router}
          />
        )
        await flushPromises()
      })
      assert.equal(ioCalls.length, 1)
      const firstSocket = createdSockets[0]
      assert.equal(firstSocket.connected, true)
      assert.equal(getActiveSocketId(), 'sid-shared-1')

      // 3. Clicking Logout in Navbar disconnects immediately and opens 0 sockets on /login
      const logoutBtn = renderer.root
        .findAllByType('button')
        .find((b) => getText(b).trim() === 'Logout')
      assert.ok(logoutBtn, 'Expected Logout button in Navbar')

      await act(async () => {
        logoutBtn.props.onClick()
        await flushPromises()
      })

      assert.equal(firstSocket.disconnectCount, 1)
      assert.equal(firstSocket.connected, false)
      assert.equal(firstSocket.listenerCount('new_order'), 0)
      assert.equal(getActiveSocketId(), null)
      assert.ok(pushedRoutes.includes('/login'))

      await act(async () => {
        renderer.update(
          <App
            Component={Login}
            pageProps={{}}
            router={currentRouter as unknown as Router}
          />
        )
        await flushPromises()
      })
      assert.equal(
        ioCalls.length,
        1,
        'Expected 0 new socket connections on /login'
      )

      // 4. Signing back in on /login keeps /login socket-free until navigating to /orders, then opens a fresh session
      const loginForm = renderer.root.findByType('form')
      await act(async () => {
        await loginForm.props.onSubmit({ preventDefault: () => {} })
        await flushPromises()
      })
      assert.equal(currentRouter.pathname, '/orders')

      await act(async () => {
        renderer.update(
          <App
            Component={Orders}
            pageProps={{}}
            router={currentRouter as unknown as Router}
          />
        )
        await flushPromises()
      })
      assert.equal(ioCalls.length, 2)
      const secondSocket = createdSockets[1]
      assert.equal(secondSocket.connected, true)
      assert.equal(getActiveSocketId(), 'sid-shared-2')

      // 5. Cross-tab storage sign-out disconnects immediately
      storage.removeItem('token')
      await act(async () => {
        storageListeners.forEach((fn) => fn({ key: 'token', newValue: null }))
        await flushPromises()
      })
      assert.equal(secondSocket.disconnectCount, 1)
      assert.equal(secondSocket.connected, false)
      assert.equal(getActiveSocketId(), null)

      // 6. Holding a short-lived token disconnects immediately when token expires
      const shortExpSeconds = Math.ceil(Date.now() / 1000) + 1
      const header = Buffer.from(
        JSON.stringify({ alg: 'HS256', typ: 'JWT' })
      ).toString('base64url')
      const payload = Buffer.from(
        JSON.stringify({
          sub: 'expiring@coffee.test',
          user_id: 3,
          is_manager: false,
          exp: shortExpSeconds,
        })
      ).toString('base64url')
      const expiringToken = `${header}.${payload}.sig`

      currentRouter = {
        ...currentRouter,
        pathname: '/orders',
        asPath: '/orders',
      }
      await act(async () => {
        setAuthToken(expiringToken)
        renderer.update(
          <App
            Component={Orders}
            pageProps={{}}
            router={currentRouter as unknown as Router}
          />
        )
        await flushPromises()
      })
      assert.equal(ioCalls.length, 3)
      const thirdSocket = createdSockets[2]
      assert.equal(thirdSocket.connected, true)

      const waitMs = Math.max(20, shortExpSeconds * 1000 - Date.now() + 40)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, waitMs))
        await flushPromises()
      })
      assert.equal(thirdSocket.disconnectCount, 1)
      assert.equal(thirdSocket.connected, false)
      assert.equal(getActiveSocketId(), null)
    } finally {
      await act(async () => {
        renderer.unmount()
      })
    }
  })

  it('does not leak a socket when unmounted immediately before async Socket.IO import resolves', async () => {
    storage.setItem(
      'token',
      createTestJwt({
        sub: 'barista@coffee.test',
        expOffsetSeconds: 3600,
        is_manager: false,
        user_id: 6,
      })
    )
    currentRouter = {
      ...currentRouter,
      pathname: '/orders',
      asPath: '/orders',
    }

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <SocketProvider>
          <Orders />
        </SocketProvider>
      )
    })
    // Immediately unmount before microtasks resolve dynamic import
    act(() => {
      renderer.unmount()
    })
    await act(async () => {
      await flushPromises()
    })

    assert.equal(ioCalls.length, 0)
    assert.equal(getActiveSocketId(), null)
  })

  it('guards listener cleanup when socket test doubles omit an off method', async () => {
    includeOffMethod = false
    storage.setItem(
      'token',
      createTestJwt({
        sub: 'barista@coffee.test',
        expOffsetSeconds: 3600,
        is_manager: false,
        user_id: 5,
      })
    )

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        <SocketProvider>
          <Orders />
        </SocketProvider>
      )
      await flushPromises()
    })

    await act(async () => {
      renderer.update(
        <SocketProvider>
          <Inventory />
        </SocketProvider>
      )
      await flushPromises()
    })

    await act(async () => {
      renderer.unmount()
    })

    assert.equal(createdSockets.length, 1)
    assert.equal(createdSockets[0].disconnectCount, 1)
  })
})
