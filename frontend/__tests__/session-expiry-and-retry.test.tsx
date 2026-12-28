import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import type { AxiosError, InternalAxiosRequestConfig } from 'axios'

const mockPush = jest.fn()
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

const mockIo = jest.fn(() => ({
  id: 'sock-test',
  connected: false,
  on: jest.fn(),
  off: jest.fn(),
  disconnect: jest.fn(),
}))

jest.mock('socket.io-client', () => ({
  io: () => mockIo(),
}))

import api from '../lib/api'
import {
  buildSessionExpiredLoginUrl,
  isAuthTokenUrl,
  isSafeNextPath,
  registerUnauthorizedNavigator,
  resetSessionExpiredRedirectState,
} from '../lib/authRedirect'
import { AuthProvider, clearAuthToken, setAuthToken } from '../hooks/useAuth'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import OrderDetailModal from '../components/OrderDetailModal'
import { clearToasts, getToastsSnapshot } from '../components/ui/use-toast'
import Dashboard from '../pages/dashboard'
import Orders from '../pages/orders'
import Inventory from '../pages/inventory'
import Reports from '../pages/reports'
import Users from '../pages/users'
import Login from '../pages/login'

const createMemoryStorage = () => {
  const store = new Map<string, string>()
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, String(value))
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
    clear: () => {
      store.clear()
    },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size
    },
  }
}

const makeJwt = (payload: {
  sub?: string
  is_manager?: boolean
  user_id?: number
  exp?: number
}): string => {
  const header = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' })
  ).toString('base64url')
  const body = Buffer.from(
    JSON.stringify({
      sub: payload.sub ?? 'manager@coffee.test',
      is_manager: payload.is_manager ?? true,
      user_id: payload.user_id ?? 1,
      exp: payload.exp ?? Math.floor(Date.now() / 1000) + 3600,
    })
  ).toString('base64url')
  return `${header}.${body}.sig`
}

const flushPromises = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

const createDeferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const getText = (node: TestRenderer.ReactTestInstance | string): string => {
  if (typeof node === 'string') return node
  return node.children
    .map((child) => (typeof child === 'string' ? child : getText(child)))
    .join('')
}

const findButtons = (root: TestRenderer.ReactTestInstance, text: string) =>
  root.findAllByType('button').filter((btn) => getText(btn).trim() === text)

const findAlerts = (root: TestRenderer.ReactTestInstance) =>
  root.findAll((node) => node.props?.role === 'alert')

const makeHttpError = (
  status: number,
  detail = 'Server error',
  url = '/orders/'
) => ({
  isAxiosError: true,
  response: { status, data: { detail } },
  config: { url },
  message: detail,
})

describe('authRedirect helpers', () => {
  test('isSafeNextPath allows relative in-app paths and rejects open redirects', () => {
    expect(isSafeNextPath('/orders')).toBe(true)
    expect(isSafeNextPath('/dashboard?tab=1')).toBe(true)
    expect(isSafeNextPath('/reports#weekly')).toBe(true)

    expect(isSafeNextPath('//evil.com')).toBe(false)
    expect(isSafeNextPath('https://evil.com/orders')).toBe(false)
    expect(isSafeNextPath('http://localhost/orders')).toBe(false)
    expect(isSafeNextPath('/\\evil.com')).toBe(false)
    expect(isSafeNextPath('/login')).toBe(false)
    expect(isSafeNextPath('/login?reason=session_expired')).toBe(false)
    expect(isSafeNextPath('javascript:alert(1)')).toBe(false)
    expect(isSafeNextPath('')).toBe(false)
    expect(isSafeNextPath(null)).toBe(false)
  })

  test('isAuthTokenUrl detects /auth/token variants and ignores other endpoints', () => {
    expect(isAuthTokenUrl('/auth/token')).toBe(true)
    expect(isAuthTokenUrl('/api/auth/token')).toBe(true)
    expect(isAuthTokenUrl('/auth/token/')).toBe(true)
    expect(isAuthTokenUrl('/api/auth/token?foo=1')).toBe(true)

    expect(isAuthTokenUrl('/orders/')).toBe(false)
    expect(isAuthTokenUrl('/auth/me')).toBe(false)
    expect(isAuthTokenUrl(undefined)).toBe(false)
  })

  test('buildSessionExpiredLoginUrl appends safe next path and omits unsafe or root paths', () => {
    expect(buildSessionExpiredLoginUrl('/orders')).toBe(
      '/login?reason=session_expired&next=%2Forders'
    )
    expect(buildSessionExpiredLoginUrl('/')).toBe(
      '/login?reason=session_expired'
    )
    expect(buildSessionExpiredLoginUrl('/login')).toBe(
      '/login?reason=session_expired'
    )
    expect(buildSessionExpiredLoginUrl('https://evil.com')).toBe(
      '/login?reason=session_expired'
    )
  })
})

describe('Centralized Axios 401 interceptor and proactive JWT expiry', () => {
  const originalWindow = (globalThis as Record<string, unknown>).window
  const originalLocalStorage = (globalThis as Record<string, unknown>)
    .localStorage

  beforeEach(() => {
    const storage = createMemoryStorage()
    ;(globalThis as Record<string, unknown>).localStorage = storage
    ;(globalThis as Record<string, unknown>).window = {
      localStorage: storage,
      location: { pathname: '/orders', search: '', assign: jest.fn() },
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }
    clearToasts()
    clearAuthToken()
    resetSessionExpiredRedirectState()
    mockPush.mockReset()
    mockUseRouter.mockReturnValue({
      pathname: '/orders',
      asPath: '/orders',
      isReady: true,
      query: {},
      push: mockPush,
    })
  })

  afterEach(() => {
    jest.useRealTimers()
    clearAuthToken()
    resetSessionExpiredRedirectState()
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window
    } else {
      ;(globalThis as Record<string, unknown>).window = originalWindow
    }
    if (originalLocalStorage === undefined) {
      delete (globalThis as Record<string, unknown>).localStorage
    } else {
      ;(globalThis as Record<string, unknown>).localStorage =
        originalLocalStorage
    }
  })

  test('interceptor clears token and redirects once on concurrent 401 responses, while skipping /auth/token', async () => {
    const token = makeJwt({})
    setAuthToken(token)
    const navSpy = jest.fn()
    const unregister = registerUnauthorizedNavigator(navSpy, () => '/orders')

    const handlers = (
      api.interceptors.response as unknown as {
        handlers: Array<{ rejected?: (error: unknown) => Promise<never> }>
      }
    ).handlers
    const rejectHandler = handlers.find(
      (h) => typeof h?.rejected === 'function'
    )?.rejected
    expect(rejectHandler).toBeDefined()

    // 1. /auth/token 401 must NOT clear token or redirect
    const authTokenErr = makeHttpError(
      401,
      'Invalid credentials',
      '/auth/token'
    )
    await expect(
      rejectHandler!(authTokenErr as unknown as AxiosError)
    ).rejects.toBe(authTokenErr)
    expect(localStorage.getItem('token')).toBe(token)
    expect(navSpy).not.toHaveBeenCalled()

    // 2. Concurrent 401s on authenticated endpoints deduplicate to a single redirect and toast
    const err1 = makeHttpError(401, 'Token expired', '/orders/')
    const err2 = makeHttpError(401, 'Token expired', '/inventory/')
    await Promise.allSettled([
      rejectHandler!(err1 as unknown as AxiosError),
      rejectHandler!(err2 as unknown as AxiosError),
    ])

    expect(localStorage.getItem('token')).toBeNull()
    expect(navSpy).toHaveBeenCalledTimes(1)
    expect(navSpy).toHaveBeenCalledWith(
      '/login?reason=session_expired&next=%2Forders'
    )
    expect(
      getToastsSnapshot().filter((t) => t.title === 'Session expired')
    ).toHaveLength(1)

    unregister()
  })

  test('AuthProvider proactive expiry timer clears expired token and redirects once without an API call', async () => {
    jest.useFakeTimers()
    const nowSec = Math.floor(Date.now() / 1000)
    const shortLivedToken = makeJwt({ exp: nowSec + 5 })
    setAuthToken(shortLivedToken)

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        <AuthProvider>
          <div>Protected content</div>
        </AuthProvider>
      )
      await flushPromises()
    })

    expect(localStorage.getItem('token')).toBe(shortLivedToken)
    expect(mockPush).not.toHaveBeenCalled()

    await act(async () => {
      jest.advanceTimersByTime(5100)
      await flushPromises()
    })

    expect(localStorage.getItem('token')).toBeNull()
    expect(mockPush).toHaveBeenCalledTimes(1)
    expect(mockPush).toHaveBeenCalledWith(
      '/login?reason=session_expired&next=%2Forders'
    )

    act(() => {
      renderer.unmount()
    })
  })
})

describe('FormErrorBanner retry button behavior', () => {
  test('renders inline Retry button, disables while retrying, and invokes onRetry on click', () => {
    const onRetry = jest.fn()
    let renderer!: TestRenderer.ReactTestRenderer

    act(() => {
      renderer = TestRenderer.create(
        <FormErrorBanner
          message="Unable to load orders"
          onRetry={onRetry}
          isRetrying={false}
        />
      )
    })

    const alerts = findAlerts(renderer.root)
    expect(alerts).toHaveLength(1)
    const retryBtns = findButtons(renderer.root, 'Retry')
    expect(retryBtns).toHaveLength(1)
    expect(retryBtns[0].props.disabled).toBe(false)

    act(() => {
      retryBtns[0].props.onClick()
    })
    expect(onRetry).toHaveBeenCalledTimes(1)

    act(() => {
      renderer.update(
        <FormErrorBanner
          message="Unable to load orders"
          onRetry={onRetry}
          isRetrying={true}
        />
      )
    })
    const retryingBtns = findButtons(renderer.root, 'Retrying...')
    expect(retryingBtns).toHaveLength(1)
    expect(retryingBtns[0].props.disabled).toBe(true)
    expect(retryingBtns[0].props['aria-busy']).toBe(true)

    act(() => {
      renderer.unmount()
    })
  })
})

describe('Inline Retry across all POS views and Login error classification', () => {
  const originalWindow = (globalThis as Record<string, unknown>).window
  const originalLocalStorage = (globalThis as Record<string, unknown>)
    .localStorage
  const originalGet = api.get
  const originalPost = api.post
  const originalPut = api.put
  const originalDelete = api.delete

  beforeEach(() => {
    const storage = createMemoryStorage()
    ;(globalThis as Record<string, unknown>).localStorage = storage
    ;(globalThis as Record<string, unknown>).window = {
      localStorage: storage,
      location: { pathname: '/dashboard', search: '', assign: jest.fn() },
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }
    clearToasts()
    resetSessionExpiredRedirectState()
    setAuthToken(makeJwt({ is_manager: true }))
    mockPush.mockReset()
    mockUseRouter.mockReturnValue({
      pathname: '/dashboard',
      asPath: '/dashboard',
      isReady: true,
      query: {},
      push: mockPush,
    })
  })

  afterEach(() => {
    api.get = originalGet
    api.post = originalPost
    api.put = originalPut
    api.delete = originalDelete
    clearAuthToken()
    resetSessionExpiredRedirectState()
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window
    } else {
      ;(globalThis as Record<string, unknown>).window = originalWindow
    }
    if (originalLocalStorage === undefined) {
      delete (globalThis as Record<string, unknown>).localStorage
    } else {
      ;(globalThis as Record<string, unknown>).localStorage =
        originalLocalStorage
    }
  })

  test('Dashboard: Retry disables while in flight and replaces error banner with summary on success', async () => {
    const retryDeferred = createDeferred<{
      data: { totalSales: number; recentOrders: [] }
    }>()
    let calls = 0
    api.get = jest.fn(() => {
      calls += 1
      if (calls === 1) {
        return Promise.reject(
          makeHttpError(500, 'Database offline', '/dashboard/summary')
        )
      }
      return retryDeferred.promise
    }) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Dashboard />)
      await flushPromises()
    })

    expect(findAlerts(renderer.root)).toHaveLength(1)
    const retryBtn = findButtons(renderer.root, 'Retry')[0]
    expect(retryBtn.props.disabled).toBe(false)

    await act(async () => {
      retryBtn.props.onClick()
      await flushPromises()
    })
    expect(findButtons(renderer.root, 'Retrying...')[0].props.disabled).toBe(
      true
    )

    await act(async () => {
      retryDeferred.resolve({ data: { totalSales: 125.5, recentOrders: [] } })
      await flushPromises()
    })
    expect(findAlerts(renderer.root)).toHaveLength(0)
    expect(getText(renderer.root)).toContain('$125.50')

    act(() => renderer.unmount())
  })

  test('Orders: Retry recovers both product picker (/inventory/) and orders table (/orders/) independently', async () => {
    let invCalls = 0
    let ordCalls = 0
    api.get = jest.fn((url: string) => {
      if (url === '/inventory/') {
        invCalls += 1
        if (invCalls === 1) {
          return Promise.reject(
            makeHttpError(503, 'Inventory unavailable', url)
          )
        }
        return Promise.resolve({
          data: [{ id: 1, name: 'Espresso', price: 3.5, stock: 10 }],
        })
      }
      if (url === '/orders/') {
        ordCalls += 1
        if (ordCalls === 1) {
          return Promise.reject(makeHttpError(503, 'Orders unavailable', url))
        }
        return Promise.resolve({
          data: [
            {
              id: 42,
              status: 'pending',
              created_at: '2026-12-09T10:00:00Z',
            },
          ],
          headers: { 'x-has-more': 'false' },
        })
      }
      return Promise.resolve({ data: [] })
    }) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Orders />)
      await flushPromises()
    })

    expect(findAlerts(renderer.root)).toHaveLength(2)
    const retryButtons = findButtons(renderer.root, 'Retry')
    expect(retryButtons).toHaveLength(2)

    // Retry products
    await act(async () => {
      retryButtons[0].props.onClick()
      await flushPromises()
    })
    expect(invCalls).toBe(2)
    expect(ordCalls).toBe(1)
    expect(findAlerts(renderer.root)).toHaveLength(1)

    // Retry orders
    const remainingRetry = findButtons(renderer.root, 'Retry')[0]
    await act(async () => {
      remainingRetry.props.onClick()
      await flushPromises()
    })
    expect(ordCalls).toBe(2)
    expect(findAlerts(renderer.root)).toHaveLength(0)
    expect(getText(renderer.root)).toContain('#42')

    act(() => renderer.unmount())
  })

  test('Inventory: Retry recovers from load error and displays products', async () => {
    let calls = 0
    api.get = jest.fn(() => {
      calls += 1
      if (calls === 1) {
        return Promise.reject(
          makeHttpError(500, 'Inventory timeout', '/inventory/')
        )
      }
      return Promise.resolve({
        data: [{ id: 1, name: 'Latte', price: 4.75, stock: 15 }],
      })
    }) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Inventory />)
      await flushPromises()
    })

    expect(findAlerts(renderer.root)).toHaveLength(1)
    await act(async () => {
      findButtons(renderer.root, 'Retry')[0].props.onClick()
      await flushPromises()
    })
    expect(findAlerts(renderer.root)).toHaveLength(0)
    expect(getText(renderer.root)).toContain('Latte')

    act(() => renderer.unmount())
  })

  test('Inventory: suppresses error toasts on HTTP 401 for save, create, and delete', async () => {
    api.get = jest.fn(() =>
      Promise.resolve({
        data: [{ id: 1, name: 'Espresso', price: 3.5, stock: 10 }],
      })
    ) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Inventory />)
      await flushPromises()
    })

    clearToasts()

    // 1. Save 401 suppresses error toast and preserves row draft
    const allInputs = renderer.root.findAllByType('input')
    const rowNameInput = allInputs.find(
      (input) => input.props.value === 'Espresso'
    )!
    await act(async () => {
      rowNameInput.props.onChange({ target: { value: 'Double Espresso' } })
    })

    api.put = jest.fn(() =>
      Promise.reject(makeHttpError(401, 'Token expired', '/inventory/1'))
    ) as unknown as typeof api.put

    const saveButton = renderer.root
      .findAllByType('button')
      .find((btn) => getText(btn).trim().startsWith('Save'))!
    await act(async () => {
      await saveButton.props.onClick()
      await flushPromises()
    })

    expect(getToastsSnapshot()).toHaveLength(0)
    expect(
      renderer.root
        .findAllByType('input')
        .some((input) => input.props.value === 'Double Espresso')
    ).toBe(true)

    // 2. Create 401 suppresses error toast and inline create error banner
    const createNameInput = renderer.root
      .findAllByType('input')
      .find((input) => input.props.placeholder === 'e.g. Flat White')!
    const createPriceInput = renderer.root
      .findAllByType('input')
      .find((input) => input.props.placeholder === 'e.g. 4.50')!
    const createStockInput = renderer.root
      .findAllByType('input')
      .find((input) => input.props.placeholder === 'e.g. 50')!

    await act(async () => {
      createNameInput.props.onChange({ target: { value: 'Flat White' } })
      createPriceInput.props.onChange({ target: { value: '4.50' } })
      createStockInput.props.onChange({ target: { value: '12' } })
    })

    api.post = jest.fn(() =>
      Promise.reject(makeHttpError(401, 'Token expired', '/inventory/'))
    ) as unknown as typeof api.post

    await act(async () => {
      await findButtons(renderer.root, 'Add Product')[0].props.onClick()
      await flushPromises()
    })

    expect(getToastsSnapshot()).toHaveLength(0)
    expect(findAlerts(renderer.root)).toHaveLength(0)

    // 3. Delete 401 suppresses error toast and dismisses delete modal
    api.delete = jest.fn(() =>
      Promise.reject(makeHttpError(401, 'Token expired', '/inventory/1'))
    ) as unknown as typeof api.delete

    const deleteButton = renderer.root
      .findAllByType('button')
      .find((btn) => getText(btn).trim().startsWith('Delete'))!
    await act(async () => {
      deleteButton.props.onClick()
    })
    expect(findButtons(renderer.root, 'Delete Product')).toHaveLength(1)

    await act(async () => {
      await findButtons(renderer.root, 'Delete Product')[0].props.onClick()
      await flushPromises()
    })

    expect(getToastsSnapshot()).toHaveLength(0)
    expect(findButtons(renderer.root, 'Delete Product')).toHaveLength(0)

    act(() => renderer.unmount())
  })

  test('Reports: Retry recovers active tab error and renders loaded sales reports', async () => {
    let calls = 0
    api.get = jest.fn(() => {
      calls += 1
      if (calls === 1) {
        return Promise.reject(
          makeHttpError(500, 'Reports timeout', '/reports/daily')
        )
      }
      return Promise.resolve({
        data: [
          {
            id: 9,
            report_type: 'daily',
            total_sales: 310.25,
            created_at: '2026-12-09T00:00:00Z',
          },
        ],
        headers: { 'x-has-more': 'false' },
      })
    }) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Reports />)
      await flushPromises()
    })

    expect(findAlerts(renderer.root)).toHaveLength(1)
    await act(async () => {
      findButtons(renderer.root, 'Retry')[0].props.onClick()
      await flushPromises()
    })
    expect(findAlerts(renderer.root)).toHaveLength(0)
    expect(getText(renderer.root)).toContain('$310.25')

    act(() => renderer.unmount())
  })

  test('Users: Retry recovers from load error and displays user list', async () => {
    let calls = 0
    api.get = jest.fn(() => {
      calls += 1
      if (calls === 1) {
        return Promise.reject(
          makeHttpError(500, 'Users service down', '/users/')
        )
      }
      return Promise.resolve({
        data: [{ id: 1, username: 'alice', is_manager: true }],
        headers: { 'x-has-more': 'false' },
      })
    }) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Users />)
      await flushPromises()
    })

    expect(findAlerts(renderer.root)).toHaveLength(1)
    await act(async () => {
      findButtons(renderer.root, 'Retry')[0].props.onClick()
      await flushPromises()
    })
    expect(findAlerts(renderer.root)).toHaveLength(0)
    expect(getText(renderer.root)).toContain('alice')

    act(() => renderer.unmount())
  })

  test('OrderDetailModal: Retry disables while loading and replaces error with order items', async () => {
    const retryDeferred = createDeferred<{
      data: {
        id: 77
        status: string
        items: Array<{
          id: number
          quantity: number
          product: { name: string }
        }>
      }
    }>()
    let calls = 0
    api.get = jest.fn(() => {
      calls += 1
      if (calls === 1) {
        return Promise.reject(
          makeHttpError(500, 'Order lookup failed', '/orders/77')
        )
      }
      return retryDeferred.promise
    }) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        <OrderDetailModal
          order={{
            id: 77,
            status: 'pending',
            created_at: '2026-12-09T10:00:00Z',
          }}
          onClose={jest.fn()}
        />
      )
      await flushPromises()
    })

    expect(findAlerts(renderer.root)).toHaveLength(1)
    expect(findButtons(renderer.root, 'Close')).toHaveLength(1)

    await act(async () => {
      findButtons(renderer.root, 'Retry')[0].props.onClick()
      await flushPromises()
    })
    expect(findButtons(renderer.root, 'Retrying...')[0].props.disabled).toBe(
      true
    )

    await act(async () => {
      retryDeferred.resolve({
        data: {
          id: 77,
          status: 'pending',
          items: [{ id: 1, quantity: 2, product: { name: 'Cappuccino' } }],
        },
      })
      await flushPromises()
    })
    expect(findAlerts(renderer.root)).toHaveLength(0)
    expect(getText(renderer.root)).toContain('Cappuccino')

    act(() => renderer.unmount())
  })

  test('Login: shows session-expired banner, classifies 401/503/network errors, and honors safe next path', async () => {
    clearAuthToken()
    mockUseRouter.mockReturnValue({
      pathname: '/login',
      asPath: '/login?reason=session_expired&next=%2Finventory',
      isReady: true,
      query: { reason: 'session_expired', next: '/inventory' },
      push: mockPush,
    })

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Login />)
      await flushPromises()
    })

    // Session expired notice is visible
    expect(getText(renderer.root)).toContain(
      'Your session has expired. Please sign in again.'
    )

    // Fill credentials
    const inputs = renderer.root.findAllByType('input')
    await act(async () => {
      inputs[0].props.onChange({ target: { value: 'barista' } })
      inputs[1].props.onChange({ target: { value: 'secret' } })
    })

    const form = renderer.root.findByType('form')

    // 1. HTTP 503 -> service busy/unavailable message
    api.post = jest.fn(() =>
      Promise.reject(makeHttpError(503, 'Service busy', '/auth/token'))
    ) as unknown as typeof api.post
    await act(async () => {
      await form.props.onSubmit({ preventDefault: jest.fn() })
      await flushPromises()
    })
    expect(getText(findAlerts(renderer.root)[0])).toContain(
      'temporarily busy or unavailable'
    )

    // 2. Network error (no response) -> connection error message
    api.post = jest.fn(() =>
      Promise.reject({
        isAxiosError: true,
        message: 'Network Error',
        config: { url: '/auth/token' } as InternalAxiosRequestConfig,
      })
    ) as unknown as typeof api.post
    await act(async () => {
      await form.props.onSubmit({ preventDefault: jest.fn() })
      await flushPromises()
    })
    expect(getText(findAlerts(renderer.root)[0])).toContain(
      'Unable to reach the server'
    )

    // 3. HTTP 401 -> Invalid credentials
    api.post = jest.fn(() =>
      Promise.reject(
        makeHttpError(401, 'Incorrect username or password', '/auth/token')
      )
    ) as unknown as typeof api.post
    await act(async () => {
      await form.props.onSubmit({ preventDefault: jest.fn() })
      await flushPromises()
    })
    expect(getText(findAlerts(renderer.root)[0])).toContain(
      'Invalid credentials'
    )

    // 4. Successful sign-in redirects to validated next=/inventory
    const staffToken = makeJwt({ sub: 'barista', is_manager: false })
    api.post = jest.fn(() =>
      Promise.resolve({ data: { access_token: staffToken } })
    ) as unknown as typeof api.post
    await act(async () => {
      await form.props.onSubmit({ preventDefault: jest.fn() })
      await flushPromises()
    })
    expect(mockPush).toHaveBeenCalledWith('/inventory')

    act(() => renderer.unmount())
  })
})
