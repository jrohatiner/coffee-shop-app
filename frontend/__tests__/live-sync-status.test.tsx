import assert from 'node:assert/strict'
import React from 'react'
import TestRenderer, { act, ReactTestInstance } from 'react-test-renderer'

const mockUseRouter = jest.fn()
jest.mock('next/router', () => ({
  useRouter: () => mockUseRouter(),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string
    children: React.ReactNode
  }) => React.createElement('a', { href, ...rest }, children),
}))

const mockIo = jest.fn()
jest.mock('socket.io-client', () => ({
  io: (...args: unknown[]) => mockIo(...args),
}))

import api, { SOCKET_ID_HEADER } from '../lib/api'
import { AuthProvider, clearAuthToken, setAuthToken } from '../hooks/useAuth'
import {
  getActiveSocketId,
  SHARED_SOCKET_RECONNECTION_OPTIONS,
  SocketConnectionStatus,
  SocketProvider,
  useSocketStatus,
} from '../hooks/useSocket'
import LiveSyncBanner from '../components/LiveSyncBanner'
import Dashboard from '../pages/dashboard'
import Inventory from '../pages/inventory'
import Orders from '../pages/orders'
import { clearToasts } from '../components/ui/use-toast'

type SocketCallback = (...args: unknown[]) => void

interface FakeManager {
  opts: { reconnection: boolean }
  listeners: Record<string, SocketCallback[]>
  on: (event: string, cb: SocketCallback) => void
  off: (event: string, cb: SocketCallback) => void
  emitManagerEvent: (event: string, payload?: unknown) => void
}

interface FakeSocket {
  id: string | undefined
  connected: boolean
  auth?: Record<string, unknown>
  connectCount: number
  disconnectCount: number
  io: FakeManager
  listeners: Record<string, SocketCallback[]>
  on: (event: string, cb: SocketCallback) => void
  off: (event: string, cb: SocketCallback) => void
  connect: () => void
  disconnect: () => void
  emitServerEvent: (event: string, payload?: unknown) => void
}

function makeJwt(
  sub = 'barista@coffee.test',
  expOffsetSeconds = 3600,
  isManager = true,
  userId = 7
): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' })
  ).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      sub,
      user_id: userId,
      is_manager: isManager,
      exp: Math.floor(Date.now() / 1000) + expOffsetSeconds,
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

async function flushPromises() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
  }
}

describe('Authenticated SocketProvider, useSocketStatus, and LiveSyncBanner', () => {
  let prevAdapter: typeof api.defaults.adapter
  let prevWindow: unknown
  let prevLocalStorage: unknown
  let hasPrevWindow = false
  let hasPrevLocalStorage = false

  let storage: ReturnType<typeof createMemoryStorage>
  let pushedRoutes: string[]
  let currentPathname: string
  let ioCalls: Array<{ origin: unknown; options: Record<string, unknown> }>
  let createdSockets: FakeSocket[]
  let initialConnected: boolean

  beforeEach(() => {
    ;(
      globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true

    prevAdapter = api.defaults.adapter
    hasPrevWindow = 'window' in globalThis
    prevWindow = (globalThis as Record<string, unknown>).window
    hasPrevLocalStorage = 'localStorage' in globalThis
    prevLocalStorage = (globalThis as Record<string, unknown>).localStorage

    storage = createMemoryStorage()
    ;(globalThis as Record<string, unknown>).localStorage = storage
    ;(globalThis as Record<string, unknown>).window = {
      localStorage: storage,
      setTimeout,
      clearTimeout,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }

    pushedRoutes = []
    currentPathname = '/orders'
    mockUseRouter.mockImplementation(() => ({
      pathname: currentPathname,
      asPath: currentPathname,
      push: (url: string) => {
        pushedRoutes.push(url)
        currentPathname = url
        return Promise.resolve(true)
      },
    }))

    ioCalls = []
    createdSockets = []
    initialConnected = false

    mockIo.mockImplementation(
      (origin: unknown, options: Record<string, unknown>): FakeSocket => {
        ioCalls.push({ origin, options })
        const index = createdSockets.length + 1
        const listeners: Record<string, SocketCallback[]> = {}
        const managerListeners: Record<string, SocketCallback[]> = {}
        const manager: FakeManager = {
          opts: { reconnection: true },
          listeners: managerListeners,
          on(event: string, cb: SocketCallback) {
            managerListeners[event] = managerListeners[event] || []
            managerListeners[event].push(cb)
          },
          off(event: string, cb: SocketCallback) {
            managerListeners[event] = (managerListeners[event] || []).filter(
              (fn) => fn !== cb
            )
          },
          emitManagerEvent(event: string, payload?: unknown) {
            for (const cb of [...(managerListeners[event] || [])]) {
              cb(payload)
            }
          },
        }
        const sock: FakeSocket = {
          id: initialConnected ? `sid-auth-${index}` : undefined,
          connected: initialConnected,
          auth: options.auth as Record<string, unknown> | undefined,
          connectCount: 0,
          disconnectCount: 0,
          io: manager,
          listeners,
          on(event: string, cb: SocketCallback) {
            listeners[event] = listeners[event] || []
            listeners[event].push(cb)
          },
          off(event: string, cb: SocketCallback) {
            listeners[event] = (listeners[event] || []).filter(
              (fn) => fn !== cb
            )
          },
          connect() {
            sock.connectCount += 1
          },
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
        }
        createdSockets.push(sock)
        return sock
      }
    )

    clearToasts()
    clearAuthToken()
  })

  afterEach(() => {
    clearToasts()
    clearAuthToken()
    jest.clearAllMocks()
    jest.useRealTimers()
    api.defaults.adapter = prevAdapter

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

  it('attaches auth.token in SocketProvider, recreates socket on token rotation, and exposes X-Socket-Id when connected', async () => {
    const firstToken = makeJwt('barista@coffee.test', 3600, true, 7)
    storage.setItem('token', firstToken)

    let latestStatus: SocketConnectionStatus = 'disconnected'
    function StatusProbe() {
      const { status } = useSocketStatus()
      latestStatus = status
      return <div data-status={status}>{status}</div>
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        <AuthProvider>
          <SocketProvider>
            <StatusProbe />
          </SocketProvider>
        </AuthProvider>
      )
      await flushPromises()
    })

    assert.equal(ioCalls.length, 1)
    assert.deepEqual(ioCalls[0].options, {
      path: '/ws/socket.io',
      transports: ['websocket', 'polling'],
      tryAllTransports: true,
      ...SHARED_SOCKET_RECONNECTION_OPTIONS,
      auth: { token: firstToken },
    })
    assert.ok(
      typeof ioCalls[0].options.reconnectionAttempts === 'number' &&
        Number.isFinite(ioCalls[0].options.reconnectionAttempts) &&
        ioCalls[0].options.reconnectionAttempts > 0
    )
    assert.equal(latestStatus, 'connecting')
    assert.equal(getActiveSocketId(), null)

    // Simulate handshake completion
    await act(async () => {
      createdSockets[0].connected = true
      createdSockets[0].id = 'sid-live-1'
      createdSockets[0].emitServerEvent('connect')
      await flushPromises()
    })

    assert.equal(latestStatus, 'connected')
    assert.equal(getActiveSocketId(), 'sid-live-1')

    let capturedSocketId: string | undefined
    api.defaults.adapter = async (config) => {
      capturedSocketId = readHeader(config.headers, SOCKET_ID_HEADER)
      return {
        data: [],
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      }
    }
    await api.get('/orders/')
    assert.equal(capturedSocketId, 'sid-live-1')

    // Rotating token for the same user recreates the shared socket with the new token
    const rotatedToken = makeJwt('barista@coffee.test', 7200, true, 7)
    await act(async () => {
      setAuthToken(rotatedToken)
      await flushPromises()
    })

    assert.equal(createdSockets[0].disconnectCount, 1)
    assert.equal(ioCalls.length, 2)
    assert.deepEqual(ioCalls[1].options.auth, { token: rotatedToken })

    await act(async () => {
      renderer.unmount()
    })
  })

  it('transitions status across disconnect, reconnect_attempt, reconnectNow, and connect events', async () => {
    const token = makeJwt('barista@coffee.test', 3600, true, 7)
    storage.setItem('token', token)

    let latestStatus: SocketConnectionStatus = 'disconnected'
    let triggerReconnect: () => void = () => {}

    function StatusProbe() {
      const { status, reconnectNow } = useSocketStatus()
      latestStatus = status
      triggerReconnect = reconnectNow
      return null
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        <AuthProvider>
          <SocketProvider>
            <StatusProbe />
          </SocketProvider>
        </AuthProvider>
      )
      await flushPromises()
    })

    const sock = createdSockets[0]
    await act(async () => {
      sock.connected = true
      sock.id = 'sid-1'
      sock.emitServerEvent('connect')
    })
    assert.equal(latestStatus, 'connected')

    // Transient network connect_error keeps reconnection enabled and marks disconnected
    await act(async () => {
      sock.connected = false
      sock.id = undefined
      sock.emitServerEvent('connect_error', new Error('xhr poll error'))
    })
    assert.equal(latestStatus, 'disconnected')
    assert.equal(sock.io.opts.reconnection, true)
    assert.equal(storage.getItem('token'), token)
    assert.equal(pushedRoutes.length, 0)

    // Manager emits reconnect_attempt -> reconnecting, reconnect_failed -> disconnected
    await act(async () => {
      sock.io.emitManagerEvent('reconnect_attempt', 1)
    })
    assert.equal(latestStatus, 'reconnecting')

    await act(async () => {
      sock.io.emitManagerEvent('reconnect_failed')
    })
    assert.equal(latestStatus, 'disconnected')

    // Disconnect -> disconnected, then manual reconnectNow() invokes socket.connect()
    await act(async () => {
      sock.emitServerEvent('disconnect', 'transport close')
    })
    assert.equal(latestStatus, 'disconnected')

    await act(async () => {
      triggerReconnect()
    })
    assert.equal(latestStatus, 'reconnecting')
    assert.equal(sock.connectCount, 1)
    assert.deepEqual(sock.auth, { token })

    // Reconnect restores connected status
    await act(async () => {
      sock.connected = true
      sock.id = 'sid-2'
      sock.io.emitManagerEvent('reconnect', 1)
    })
    assert.equal(latestStatus, 'connected')
    assert.equal(getActiveSocketId(), 'sid-2')

    await act(async () => {
      renderer.unmount()
    })
    for (const ev of [
      'connect',
      'disconnect',
      'connect_error',
      'reconnect_attempt',
      'reconnect',
      'reconnect_error',
      'reconnect_failed',
    ]) {
      assert.equal(
        (sock.listeners[ev] || []).length,
        0,
        `Expected 0 socket ${ev} listeners after unmount`
      )
    }
    for (const ev of [
      'reconnect_attempt',
      'reconnect',
      'reconnect_error',
      'reconnect_failed',
    ]) {
      assert.equal(
        (sock.io.listeners[ev] || []).length,
        0,
        `Expected 0 manager ${ev} listeners after unmount`
      )
    }
  })

  it('stops retries, clears stale token, and redirects to /login on auth connect_error', async () => {
    const token = makeJwt('barista@coffee.test', 3600, true, 7)
    storage.setItem('token', token)

    let latestStatus: SocketConnectionStatus = 'disconnected'
    function StatusProbe() {
      const { status } = useSocketStatus()
      latestStatus = status
      return null
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        <AuthProvider>
          <SocketProvider>
            <StatusProbe />
          </SocketProvider>
        </AuthProvider>
      )
      await flushPromises()
    })

    const sock = createdSockets[0]
    await act(async () => {
      sock.emitServerEvent(
        'connect_error',
        new Error('Connection rejected by server')
      )
      await flushPromises()
    })

    assert.equal(latestStatus, 'auth_error')
    assert.equal(sock.io.opts.reconnection, false)
    assert.ok(sock.disconnectCount >= 1)
    assert.equal(storage.getItem('token'), null)
    assert.equal(getActiveSocketId(), null)
    assert.ok(pushedRoutes.includes('/login'))

    await act(async () => {
      renderer.unmount()
    })
  })

  it('stops retries and marks auth_error when connect_error fires after token expiration', async () => {
    const token = makeJwt('barista@coffee.test', 2, true, 7)
    storage.setItem('token', token)

    let latestStatus: SocketConnectionStatus = 'disconnected'
    function StatusProbe() {
      const { status } = useSocketStatus()
      latestStatus = status
      return null
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        <AuthProvider>
          <SocketProvider>
            <StatusProbe />
          </SocketProvider>
        </AuthProvider>
      )
      await flushPromises()
    })

    const sock = createdSockets[0]
    const dateNowSpy = jest
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + 10_000)
    try {
      await act(async () => {
        sock.emitServerEvent('connect_error', new Error('xhr poll error'))
        await flushPromises()
      })
    } finally {
      dateNowSpy.mockRestore()
    }

    assert.equal(latestStatus, 'auth_error')
    assert.equal(sock.io.opts.reconnection, false)
    assert.ok(sock.disconnectCount >= 1)
    assert.equal(storage.getItem('token'), null)
    assert.equal(getActiveSocketId(), null)
    assert.ok(pushedRoutes.includes('/login'))

    await act(async () => {
      renderer.unmount()
    })
  })

  it('renders LiveSyncBanner with accessible semantics, hides when connected or during initial grace window, and triggers actions', async () => {
    jest.useFakeTimers()
    const onRefresh = jest.fn()
    const onReconnect = jest.fn()

    // 1. Hidden when connected
    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        <LiveSyncBanner
          statusOverride="connected"
          onRefresh={onRefresh}
          onReconnectOverride={onReconnect}
        />
      )
    })
    assert.equal(renderer.toJSON(), null)

    // 2. Hidden during initial connecting grace window, appears if still connecting after 2s
    await act(async () => {
      renderer.update(
        <LiveSyncBanner
          statusOverride="connecting"
          onRefresh={onRefresh}
          onReconnectOverride={onReconnect}
          initialGraceMs={2000}
        />
      )
    })
    assert.equal(renderer.toJSON(), null)

    await act(async () => {
      jest.advanceTimersByTime(2000)
    })
    const delayedBanner = renderer.root.findByProps({
      'data-testid': 'live-sync-banner',
    })
    assert.equal(delayedBanner.props.role, 'status')
    assert.equal(delayedBanner.props['aria-live'], 'polite')

    // 3. Visible when disconnected with Reconnect now and Refresh data controls
    await act(async () => {
      renderer.update(
        <LiveSyncBanner
          statusOverride="disconnected"
          onRefresh={onRefresh}
          onReconnectOverride={onReconnect}
        />
      )
    })
    const banner = renderer.root.findByProps({
      'data-testid': 'live-sync-banner',
    })
    assert.ok(
      getText(banner).includes('Live updates paused'),
      'Expected plain-language paused message'
    )

    const buttons = banner.findAllByType('button')
    const reconnectBtn = buttons.find(
      (b) => getText(b).trim() === 'Reconnect now'
    )
    const refreshBtn = buttons.find((b) => getText(b).trim() === 'Refresh data')
    assert.ok(reconnectBtn)
    assert.ok(refreshBtn)

    await act(async () => {
      reconnectBtn.props.onClick()
      refreshBtn.props.onClick()
      await flushPromises()
    })
    assert.equal(onReconnect.mock.calls.length, 1)
    assert.equal(onRefresh.mock.calls.length, 1)

    // 4. Hidden on /login even if disconnected
    currentPathname = '/login'
    await act(async () => {
      renderer.update(
        <LiveSyncBanner
          statusOverride="disconnected"
          onRefresh={onRefresh}
          onReconnectOverride={onReconnect}
        />
      )
    })
    assert.equal(renderer.toJSON(), null)

    await act(async () => {
      renderer.unmount()
    })
  })

  it('shows LiveSyncBanner on Inventory when disconnected and auto-refreshes inventory data on reconnect', async () => {
    initialConnected = true
    currentPathname = '/inventory'
    storage.setItem('token', makeJwt('manager@coffee.test', 3600, true, 1))

    let inventoryGetCount = 0
    api.defaults.adapter = async (config) => {
      const cleanPath = (config.url ?? '').replace(/\?.*$/, '')
      if (cleanPath.endsWith('/inventory/') && config.method === 'get') {
        inventoryGetCount += 1
        return {
          data: [
            {
              id: 1,
              name: 'Espresso',
              price: 3.5,
              stock: 20 - inventoryGetCount,
            },
          ],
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
      renderer = TestRenderer.create(
        <AuthProvider>
          <SocketProvider>
            <Inventory />
          </SocketProvider>
        </AuthProvider>
      )
      await flushPromises()
    })

    assert.equal(inventoryGetCount, 1)
    assert.equal(
      renderer.root.findAllByProps({ 'data-testid': 'live-sync-banner' })
        .length,
      0
    )

    // Disconnect -> banner appears
    const sock = createdSockets[0]
    await act(async () => {
      sock.connected = false
      sock.id = undefined
      sock.emitServerEvent('disconnect', 'transport close')
      await flushPromises()
    })

    const banners = renderer.root.findAllByProps({
      'data-testid': 'live-sync-banner',
    })
    assert.equal(banners.length, 1)

    // Reconnect -> banner disappears and inventory reloads automatically
    await act(async () => {
      sock.connected = true
      sock.id = 'sid-restored-1'
      sock.emitServerEvent('connect')
      await flushPromises()
    })

    assert.equal(
      renderer.root.findAllByProps({ 'data-testid': 'live-sync-banner' })
        .length,
      0
    )
    assert.equal(inventoryGetCount, 2)

    await act(async () => {
      renderer.unmount()
    })
  })

  it('shows LiveSyncBanner on Orders when disconnected and auto-refreshes orders and products on reconnect', async () => {
    initialConnected = true
    currentPathname = '/orders'
    storage.setItem('token', makeJwt('barista@coffee.test', 3600, false, 3))

    let ordersGetCount = 0
    let inventoryGetCount = 0
    api.defaults.adapter = async (config) => {
      const cleanPath = (config.url ?? '').replace(/\?.*$/, '')
      if (cleanPath.endsWith('/orders/') && config.method === 'get') {
        ordersGetCount += 1
        return {
          data: [
            {
              id: 100 + ordersGetCount,
              status: 'pending',
              created_at: '2026-12-09T10:00:00Z',
            },
          ],
          status: 200,
          statusText: 'OK',
          headers: { 'x-has-more': 'false' },
          config,
        }
      }
      if (cleanPath.endsWith('/inventory/') && config.method === 'get') {
        inventoryGetCount += 1
        return {
          data: [{ id: 1, name: 'Espresso', price: 3.5, stock: 24 }],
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
      renderer = TestRenderer.create(
        <AuthProvider>
          <SocketProvider>
            <Orders />
          </SocketProvider>
        </AuthProvider>
      )
      await flushPromises()
    })

    assert.equal(ordersGetCount, 1)
    assert.equal(inventoryGetCount, 1)
    assert.equal(
      renderer.root.findAllByProps({ 'data-testid': 'live-sync-banner' })
        .length,
      0
    )

    // Disconnect -> banner appears
    const sock = createdSockets[0]
    await act(async () => {
      sock.connected = false
      sock.id = undefined
      sock.emitServerEvent('disconnect', 'transport close')
      await flushPromises()
    })

    const banner = renderer.root.findByProps({
      'data-testid': 'live-sync-banner',
    })
    assert.equal(banner.props.role, 'status')
    assert.equal(banner.props['aria-live'], 'polite')

    // Reconnect -> banner hides and both fetchOrders and loadProducts run automatically
    await act(async () => {
      sock.connected = true
      sock.id = 'sid-orders-restored'
      sock.emitServerEvent('connect')
      await flushPromises()
    })

    assert.equal(
      renderer.root.findAllByProps({ 'data-testid': 'live-sync-banner' })
        .length,
      0
    )
    assert.equal(ordersGetCount, 2)
    assert.equal(inventoryGetCount, 2)

    await act(async () => {
      renderer.unmount()
    })
  })

  it('shows LiveSyncBanner on Dashboard when disconnected and auto-refreshes summary on reconnect', async () => {
    initialConnected = true
    currentPathname = '/dashboard'
    storage.setItem('token', makeJwt('manager@coffee.test', 3600, true, 1))

    let summaryGetCount = 0
    api.defaults.adapter = async (config) => {
      const cleanPath = (config.url ?? '').replace(/\?.*$/, '')
      if (cleanPath.endsWith('/dashboard/summary') && config.method === 'get') {
        summaryGetCount += 1
        return {
          data: {
            totalSales: 100 * summaryGetCount,
            recentOrders: [
              {
                id: 500 + summaryGetCount,
                status: 'pending',
                created_at: '2026-12-10T10:00:00Z',
                total_price: 12.5,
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
      renderer = TestRenderer.create(
        <AuthProvider>
          <SocketProvider>
            <Dashboard />
          </SocketProvider>
        </AuthProvider>
      )
      await flushPromises()
    })

    assert.equal(summaryGetCount, 1)
    assert.equal(
      renderer.root.findAllByProps({ 'data-testid': 'live-sync-banner' })
        .length,
      0
    )

    // Disconnect -> banner appears
    const sock = createdSockets[0]
    await act(async () => {
      sock.connected = false
      sock.id = undefined
      sock.emitServerEvent('disconnect', 'transport close')
      await flushPromises()
    })

    const banner = renderer.root.findByProps({
      'data-testid': 'live-sync-banner',
    })
    assert.equal(banner.props.role, 'status')
    assert.equal(banner.props['aria-live'], 'polite')

    // Reconnect -> banner hides and /dashboard/summary reloads automatically
    await act(async () => {
      sock.connected = true
      sock.id = 'sid-dashboard-restored'
      sock.emitServerEvent('connect')
      await flushPromises()
    })

    assert.equal(
      renderer.root.findAllByProps({ 'data-testid': 'live-sync-banner' })
        .length,
      0
    )
    assert.equal(summaryGetCount, 2)

    await act(async () => {
      renderer.unmount()
    })
  })

  it('detaches socket and manager listeners on unmount and falls back to disconnected on dynamic socket initialization failure', async () => {
    const token = makeJwt('barista@coffee.test', 3600, true, 7)
    storage.setItem('token', token)

    let latestStatus: SocketConnectionStatus = 'disconnected'
    let triggerReconnect: () => void = () => {}
    function StatusProbe() {
      const { status, reconnectNow } = useSocketStatus()
      latestStatus = status
      triggerReconnect = reconnectNow
      return null
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        <AuthProvider>
          <SocketProvider>
            <StatusProbe />
          </SocketProvider>
        </AuthProvider>
      )
      await flushPromises()
    })

    const sock = createdSockets[0]
    await act(async () => {
      sock.io.emitManagerEvent('reconnect_attempt', 1)
    })
    assert.equal(latestStatus, 'reconnecting')

    await act(async () => {
      sock.io.emitManagerEvent('reconnect_error', new Error('network error'))
    })
    assert.equal(latestStatus, 'disconnected')

    await act(async () => {
      sock.io.emitManagerEvent('reconnect_attempt', 2)
    })
    assert.equal(latestStatus, 'reconnecting')

    await act(async () => {
      sock.io.emitManagerEvent('reconnect_failed')
    })
    assert.equal(latestStatus, 'disconnected')

    await act(async () => {
      sock.connected = true
      sock.id = 'sid-reconnected'
      sock.io.emitManagerEvent('reconnect', 2)
    })
    assert.equal(latestStatus, 'connected')
    assert.equal(getActiveSocketId(), 'sid-reconnected')

    await act(async () => {
      triggerReconnect()
    })
    assert.deepEqual(sock.auth, { token })
    assert.equal(sock.connectCount, 1)

    await act(async () => {
      renderer.unmount()
    })

    for (const event of [
      'connect',
      'disconnect',
      'connect_error',
      'reconnect_attempt',
      'reconnect',
      'reconnect_error',
      'reconnect_failed',
    ]) {
      assert.equal(
        (sock.listeners[event] || []).length,
        0,
        `Expected 0 remaining socket listeners for ${event}`
      )
    }
    for (const event of [
      'reconnect_attempt',
      'reconnect',
      'reconnect_error',
      'reconnect_failed',
    ]) {
      assert.equal(
        (sock.io.listeners[event] || []).length,
        0,
        `Expected 0 remaining manager listeners for ${event}`
      )
    }

    // Dynamic import / initialization rejection sets status to disconnected when mounted
    mockIo.mockImplementationOnce(() => {
      throw new Error('ChunkLoadError')
    })

    let failingRenderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      failingRenderer = TestRenderer.create(
        <AuthProvider>
          <SocketProvider>
            <StatusProbe />
          </SocketProvider>
        </AuthProvider>
      )
      await flushPromises()
    })

    assert.equal(latestStatus, 'disconnected')

    await act(async () => {
      failingRenderer.unmount()
    })
  })
})
