import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, it } from 'node:test'
import React from 'react'
import TestRenderer, { act, ReactTestInstance } from 'react-test-renderer'
import type { Router } from 'next/router'
import api, { resolveApiBaseUrl } from '../lib/api'
import { clearAuthToken } from '../hooks/useAuth'
import { clearToasts } from '../components/ui/use-toast'

const requireModule = createRequire(__filename)
const routerModule = requireModule('next/router') as {
  useRouter: () => FakeRouter
}
const socketIoModule = requireModule('socket.io-client') as {
  io: () => { on: () => void; disconnect: () => void }
}

type FakeRouter = {
  pathname: string
  asPath: string
  query?: Record<string, string>
  push: (url: string) => Promise<boolean>
}

import App, { PageWithTitle } from '../pages/_app'
import Dashboard from '../pages/dashboard'
import Inventory from '../pages/inventory'
import Orders from '../pages/orders'
import Users from '../pages/users'

const SAMPLE_HTML =
  '<!DOCTYPE html><html><head><title>Orders</title></head><body><h1>Static HTML Collision</h1></body></html>'

function makeValidJwt(sub = 'manager@coffee.test', isManager = true): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' })
  ).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      sub,
      is_manager: isManager,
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

function getText(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === 'string' ? child : getText(child)))
    .join('')
}

async function flushPromises() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('resolveApiBaseUrl', () => {
  const envRecord = process.env as Record<string, string | undefined>
  let prevApiUrl: string | undefined
  let hasPrevApiUrl = false
  let prevNodeEnv: string | undefined
  let hasPrevNodeEnv = false

  beforeEach(() => {
    hasPrevApiUrl = 'NEXT_PUBLIC_API_URL' in envRecord
    prevApiUrl = envRecord.NEXT_PUBLIC_API_URL
    hasPrevNodeEnv = 'NODE_ENV' in envRecord
    prevNodeEnv = envRecord.NODE_ENV
  })

  afterEach(() => {
    if (hasPrevApiUrl) {
      envRecord.NEXT_PUBLIC_API_URL = prevApiUrl
    } else {
      delete envRecord.NEXT_PUBLIC_API_URL
    }
    if (hasPrevNodeEnv) {
      envRecord.NODE_ENV = prevNodeEnv
    } else {
      delete envRecord.NODE_ENV
    }
  })

  it('maps "/" and unset production URLs to "/api" while keeping "http://localhost:8000" in local development', () => {
    envRecord.NEXT_PUBLIC_API_URL = '/'
    envRecord.NODE_ENV = 'production'
    assert.equal(resolveApiBaseUrl(), '/api')

    envRecord.NEXT_PUBLIC_API_URL = '/'
    envRecord.NODE_ENV = 'development'
    assert.equal(resolveApiBaseUrl(), '/api')

    envRecord.NEXT_PUBLIC_API_URL = '///'
    envRecord.NODE_ENV = 'production'
    assert.equal(resolveApiBaseUrl(), '/api')

    delete envRecord.NEXT_PUBLIC_API_URL
    envRecord.NODE_ENV = 'production'
    assert.equal(resolveApiBaseUrl(), '/api')

    envRecord.NEXT_PUBLIC_API_URL = '   '
    envRecord.NODE_ENV = 'production'
    assert.equal(resolveApiBaseUrl(), '/api')

    delete envRecord.NEXT_PUBLIC_API_URL
    envRecord.NODE_ENV = 'development'
    assert.equal(resolveApiBaseUrl(), 'http://localhost:8000')

    envRecord.NEXT_PUBLIC_API_URL = '/api/'
    envRecord.NODE_ENV = 'production'
    assert.equal(resolveApiBaseUrl(), '/api')

    envRecord.NEXT_PUBLIC_API_URL =
      'https://coffee-backend-example.us-central1.run.app/'
    envRecord.NODE_ENV = 'production'
    assert.equal(
      resolveApiBaseUrl(),
      'https://coffee-backend-example.us-central1.run.app'
    )
  })
})

describe('POS HTML / non-array payload guards and App ErrorBoundary', () => {
  const originalApiGet = api.get
  let originalUseRouter: typeof routerModule.useRouter
  let originalSocketIo: typeof socketIoModule.io
  let currentRouter: FakeRouter

  beforeEach(() => {
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    originalUseRouter = routerModule.useRouter
    originalSocketIo = socketIoModule.io
    currentRouter = {
      pathname: '/orders',
      asPath: '/orders',
      query: {},
      push: (url: string) => {
        currentRouter = {
          ...currentRouter,
          pathname: url,
          asPath: url,
        }
        return Promise.resolve(true)
      },
    }
    routerModule.useRouter = () => currentRouter
    socketIoModule.io = () => ({
      on: () => {},
      disconnect: () => {},
    })
    clearToasts()
    clearAuthToken()
    const storage = createMemoryStorage()
    storage.setItem('token', makeValidJwt())
    ;(globalThis as Record<string, unknown>).localStorage = storage
  })

  afterEach(() => {
    api.get = originalApiGet
    routerModule.useRouter = originalUseRouter
    socketIoModule.io = originalSocketIo
    clearToasts()
    clearAuthToken()
  })

  it('renders FormErrorBanner alerts with zero .map crashes when HTML strings are returned to Orders, Inventory, Users, or Dashboard', async () => {
    api.get = (async () =>
      ({
        data: SAMPLE_HTML,
        headers: {},
      }) as unknown as Awaited<ReturnType<typeof api.get>>) as typeof api.get

    // 1. Orders page (fetches both /orders and /inventory)
    let ordersRenderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        ordersRenderer = TestRenderer.create(<Orders />)
        await flushPromises()
      })
      const alerts = ordersRenderer.root.findAll(
        (n) => typeof n.type === 'string' && n.props.role === 'alert'
      )
      assert.equal(alerts.length, 2)
      assert.ok(alerts.every((a) => getText(a).length > 0))
    } finally {
      ordersRenderer?.unmount()
    }

    // 2. Inventory page
    let inventoryRenderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        inventoryRenderer = TestRenderer.create(<Inventory />)
        await flushPromises()
      })
      const alerts = inventoryRenderer.root.findAll(
        (n) => typeof n.type === 'string' && n.props.role === 'alert'
      )
      assert.equal(alerts.length, 1)
      assert.match(getText(alerts[0]), /Invalid inventory response/i)
    } finally {
      inventoryRenderer?.unmount()
    }

    // 3. Users page
    let usersRenderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        usersRenderer = TestRenderer.create(<Users />)
        await flushPromises()
      })
      const alerts = usersRenderer.root.findAll(
        (n) => typeof n.type === 'string' && n.props.role === 'alert'
      )
      assert.equal(alerts.length, 1)
      assert.match(getText(alerts[0]), /Invalid users response/i)
    } finally {
      usersRenderer?.unmount()
    }

    // 4. Dashboard page (HTML string, array, and non-array recentOrders)
    for (const invalidPayload of [
      SAMPLE_HTML,
      [],
      null,
      { totalSales: 25, recentOrders: SAMPLE_HTML },
    ]) {
      api.get = (async () =>
        ({
          data: invalidPayload,
          headers: {},
        }) as unknown as Awaited<ReturnType<typeof api.get>>) as typeof api.get

      let dashRenderer!: TestRenderer.ReactTestRenderer
      try {
        await act(async () => {
          dashRenderer = TestRenderer.create(<Dashboard />)
          await flushPromises()
        })
        const alerts = dashRenderer.root.findAll(
          (n) => typeof n.type === 'string' && n.props.role === 'alert'
        )
        assert.equal(alerts.length, 1)
        assert.match(getText(alerts[0]), /Invalid dashboard summary response/i)
      } finally {
        dashRenderer?.unmount()
      }
    }
  })

  it('catches route child render errors in _app.tsx ErrorBoundary while keeping Navbar accessible, recovers on Retry, and resets on navigation', async () => {
    const globals = globalThis as Record<string, unknown>
    const hadPrevWindow = 'window' in globals
    const prevWindow = globals.window
    const hadPrevSelf = 'self' in globals
    const prevSelf = globals.self
    const mockWin = {
      setTimeout,
      clearTimeout,
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    globals.window = mockWin
    globals.self = mockWin

    const originalConsoleError = console.error
    console.error = () => {}

    let shouldThrow = true
    const FlakyRoute: PageWithTitle = () => {
      if (shouldThrow) {
        throw new Error('Simulated route render crash')
      }
      return <h1>Recovered Orders View</h1>
    }

    const HealthyInventoryRoute: PageWithTitle = () => (
      <h1>Healthy Inventory View</h1>
    )

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <App
            Component={FlakyRoute}
            pageProps={{}}
            router={currentRouter as unknown as Router}
          />
        )
        await flushPromises()
      })

      // Navbar remains rendered and accessible while main shows ErrorBoundary fallback
      const nav = renderer.root.findAll(
        (n) => n.type === 'nav' && n.props['aria-label'] === 'Primary'
      )
      assert.equal(nav.length, 1)

      const mainNode = renderer.root.findByType('main')
      const fallbackAlerts = mainNode.findAll(
        (n) => typeof n.type === 'string' && n.props.role === 'alert'
      )
      assert.equal(fallbackAlerts.length, 1)
      assert.match(getText(fallbackAlerts[0]), /Something went wrong/i)

      const retryButton = mainNode
        .findAllByType('button')
        .find((b) => getText(b).trim() === 'Retry')
      assert.ok(retryButton, 'Expected Retry button in ErrorBoundary fallback')

      // Recover via Retry button
      shouldThrow = false
      await act(async () => {
        retryButton.props.onClick()
        await flushPromises()
      })
      assert.match(getText(mainNode), /Recovered Orders View/)

      // Trigger another error, then verify route navigation resets ErrorBoundary automatically
      shouldThrow = true
      await act(async () => {
        renderer.update(
          <App
            Component={FlakyRoute}
            pageProps={{ trigger: 2 }}
            router={currentRouter as unknown as Router}
          />
        )
        await flushPromises()
      })
      assert.match(getText(mainNode), /Something went wrong/i)

      currentRouter = {
        ...currentRouter,
        pathname: '/inventory',
        asPath: '/inventory',
      }
      await act(async () => {
        renderer.update(
          <App
            Component={HealthyInventoryRoute}
            pageProps={{}}
            router={currentRouter as unknown as Router}
          />
        )
        await flushPromises()
      })
      assert.match(getText(mainNode), /Healthy Inventory View/)
      assert.doesNotMatch(getText(mainNode), /Something went wrong/i)
    } finally {
      console.error = originalConsoleError
      renderer?.unmount()
      if (hadPrevWindow) {
        globals.window = prevWindow
      } else {
        delete globals.window
      }
      if (hadPrevSelf) {
        globals.self = prevSelf
      } else {
        delete globals.self
      }
    }
  })
})
