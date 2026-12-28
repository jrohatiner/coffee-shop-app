import React from 'react'
import TestRenderer, { act, ReactTestInstance } from 'react-test-renderer'

;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const mockApi = {
  get: jest.fn(),
  post: jest.fn(),
  put: jest.fn(),
  delete: jest.fn(),
}

jest.mock('../lib/api', () => ({
  __esModule: true,
  default: {
    get: (...args: unknown[]) => mockApi.get(...args),
    post: (...args: unknown[]) => mockApi.post(...args),
    put: (...args: unknown[]) => mockApi.put(...args),
    delete: (...args: unknown[]) => mockApi.delete(...args),
  },
}))

const mockToast = jest.fn()
jest.mock('../components/ui/use-toast', () => ({
  toast: (...args: unknown[]) => mockToast(...args),
}))

const mockRouterPush = jest.fn(() => Promise.resolve(true))
jest.mock('next/router', () => ({
  useRouter: () => ({
    pathname: '/inventory',
    query: {},
    push: mockRouterPush,
  }),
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

const mockUser = {
  exp: 4102444800,
  sub: 'manager',
  user_id: 1,
  is_manager: true,
}

jest.mock('../hooks/useAuth', () => ({
  useAuth: () => mockUser,
  useAuthUser: () => mockUser,
  clearAuthToken: jest.fn(),
}))

type Listener = (...args: unknown[]) => void
let socketListeners: Record<string, Listener[]> = {}
const mockSocket = {
  id: 'sock-latest-req-1',
  connected: true,
  on: jest.fn((event: string, cb: Listener) => {
    socketListeners[event] = socketListeners[event] || []
    socketListeners[event].push(cb)
  }),
  off: jest.fn((event: string, cb: Listener) => {
    socketListeners[event] = (socketListeners[event] || []).filter(
      (fn) => fn !== cb
    )
  }),
  disconnect: jest.fn(),
}

jest.mock('../hooks/useSocket', () => ({
  detachSocketListener: (
    socket: { off?: (event: string, listener: Listener) => void },
    event: string,
    listener: Listener
  ) => {
    socket.off?.(event, listener)
  },
  useSocket: (onReady?: (s: typeof mockSocket) => (() => void) | void) => {
    React.useEffect(() => {
      if (onReady) return onReady(mockSocket)
    }, [onReady])
    return { current: mockSocket }
  },
  useSocketStatus: () => ({ status: 'connected' as const }),
}))

import {
  isCanceledRequest,
  LatestRequestController,
  useLatestRequest,
} from '../hooks/useLatestRequest'
import Dashboard from '../pages/dashboard'
import Inventory from '../pages/inventory'
import Orders from '../pages/orders'
import Reports from '../pages/reports'
import Users from '../pages/users'
import OrderDetailModal from '../components/OrderDetailModal'
import { createDeferred, flushPromises, getText } from './test-helpers'

type RequestConfig = {
  params?: Record<string, unknown>
  signal?: AbortSignal
}

type CapturedRequest<T = unknown> = {
  url: string
  config?: RequestConfig
  signal?: AbortSignal
  deferred: ReturnType<typeof createDeferred<T>>
  abortObservedBeforeNextCall?: boolean
}

function makeCanceledError(kind: 'abort' | 'axios' | 'code' = 'axios') {
  if (kind === 'abort') {
    const err = new Error('The operation was aborted.')
    err.name = 'AbortError'
    return err
  }
  if (kind === 'code') {
    return { code: 'ERR_CANCELED', message: 'canceled' }
  }
  const err = new Error('canceled') as Error & { code?: string }
  err.name = 'CanceledError'
  err.code = 'ERR_CANCELED'
  return err
}

function findButtonByText(
  root: ReactTestInstance,
  label: string
): ReactTestInstance {
  const match = root
    .findAllByType('button')
    .find((btn) => getText(btn) === label)
  if (!match) {
    throw new Error(`Button "${label}" not found`)
  }
  return match
}

function getAlertTexts(root: ReactTestInstance): string[] {
  return root
    .findAll((node) => node.props?.role === 'alert')
    .map((node) => getText(node))
    .filter(Boolean)
}

function createSignalTrackingMock<T = unknown>(
  autoRejectOnAbort = true
): {
  requests: CapturedRequest<T>[]
  handler: (url: string, config?: RequestConfig) => Promise<T>
} {
  const requests: CapturedRequest<T>[] = []
  const handler = (url: string, config?: RequestConfig): Promise<T> => {
    const deferred = createDeferred<T>()
    const signal = config?.signal
    const entry: CapturedRequest<T> = { url, config, signal, deferred }
    requests.push(entry)

    if (autoRejectOnAbort && signal) {
      const rejectCanceled = () => {
        deferred.reject(makeCanceledError('axios'))
      }
      if (signal.aborted) {
        rejectCanceled()
      } else {
        signal.addEventListener('abort', rejectCanceled, { once: true })
      }
    }

    return deferred.promise
  }
  return { requests, handler }
}

describe('isCanceledRequest', () => {
  it('detects AbortError, CanceledError, ERR_CANCELED, and __CANCEL__', () => {
    expect(isCanceledRequest({ name: 'AbortError' })).toBe(true)
    expect(isCanceledRequest({ name: 'CanceledError' })).toBe(true)
    expect(isCanceledRequest({ code: 'ERR_CANCELED' })).toBe(true)
    expect(isCanceledRequest({ __CANCEL__: true })).toBe(true)
    expect(isCanceledRequest(makeCanceledError('abort'))).toBe(true)
    expect(isCanceledRequest(makeCanceledError('axios'))).toBe(true)
  })

  it('returns false for non-canceled values and HTTP errors', () => {
    expect(isCanceledRequest(null)).toBe(false)
    expect(isCanceledRequest(undefined)).toBe(false)
    expect(isCanceledRequest('canceled')).toBe(false)
    expect(isCanceledRequest(new Error('Network Error'))).toBe(false)
    expect(isCanceledRequest({ response: { status: 401 } })).toBe(false)
    expect(isCanceledRequest({ response: { status: 500 } })).toBe(false)
  })
})

describe('useLatestRequest hook', () => {
  it('aborts prior unsettled signal on supersede, skips abort on settled signal, and tracks stale sequence checks', () => {
    let controller!: LatestRequestController

    function Harness() {
      controller = useLatestRequest()
      return null
    }

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(<Harness />)
    })

    const first = controller.begin()
    expect(first.signal).toBeInstanceOf(AbortSignal)
    expect(first.signal.aborted).toBe(false)
    expect(first.isCurrent()).toBe(true)

    // Superseding an unsettled request aborts the first signal before returning the second
    const second = controller.begin()
    expect(first.signal.aborted).toBe(true)
    expect(first.isCurrent()).toBe(false)
    expect(second.signal.aborted).toBe(false)
    expect(second.isCurrent()).toBe(true)

    // Settling the second request prevents aborting it when a third request begins
    second.settle()
    const third = controller.begin()
    expect(second.signal.aborted).toBe(false)
    expect(second.isCurrent()).toBe(false)
    expect(third.signal.aborted).toBe(false)
    expect(third.isCurrent()).toBe(true)

    // Late settle() from a stale handle must not clear the newer active request
    first.settle()
    controller.abort()
    expect(third.signal.aborted).toBe(true)
    expect(third.isCurrent()).toBe(false)

    act(() => {
      renderer.unmount()
    })
  })

  it('automatically aborts an unsettled active request on unmount and ignores already-settled requests', () => {
    let controller!: LatestRequestController

    function Harness() {
      controller = useLatestRequest()
      return null
    }

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(<Harness />)
    })

    const active = controller.begin()
    expect(active.signal.aborted).toBe(false)

    act(() => {
      renderer.unmount()
    })
    expect(active.signal.aborted).toBe(true)
    expect(active.isCurrent()).toBe(false)

    // Mount again and verify settled request is not aborted on unmount
    act(() => {
      renderer = TestRenderer.create(<Harness />)
    })
    const settled = controller.begin()
    settled.settle()

    act(() => {
      renderer.unmount()
    })
    expect(settled.signal.aborted).toBe(false)
    expect(settled.isCurrent()).toBe(false)
  })
})

describe('Interactive view AbortController adoption', () => {
  beforeEach(() => {
    jest.useRealTimers()
    jest.clearAllMocks()
    socketListeners = {}
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('Inventory: aborts superseded /inventory/ request on search, pagination, and socket reload, and aborts on unmount with no error banner', async () => {
    jest.useFakeTimers()
    const tracker = createSignalTrackingMock()
    let prevAbortedAtCallStart = false

    mockApi.get.mockImplementation((url: string, config?: RequestConfig) => {
      if (tracker.requests.length > 0) {
        const previous = tracker.requests[tracker.requests.length - 1]
        prevAbortedAtCallStart = Boolean(previous.signal?.aborted)
      }
      return tracker.handler(url, config)
    })

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Inventory />)
      await flushPromises()
    })

    expect(tracker.requests).toHaveLength(1)
    expect(tracker.requests[0].url).toBe('/inventory/')
    expect(tracker.requests[0].signal).toBeInstanceOf(AbortSignal)
    expect(tracker.requests[0].signal?.aborted).toBe(false)

    // Typing a search query while request #1 is still pending aborts request #1 before request #2 starts
    const searchInput = renderer.root.findByProps({ id: 'inventory-search' })
    await act(async () => {
      searchInput.props.onChange({ target: { value: 'latte' } })
    })
    await act(async () => {
      jest.advanceTimersByTime(300)
      await flushPromises()
    })

    expect(tracker.requests).toHaveLength(2)
    expect(tracker.requests[0].signal?.aborted).toBe(true)
    expect(prevAbortedAtCallStart).toBe(true)
    expect(tracker.requests[1].signal?.aborted).toBe(false)
    expect(getAlertTexts(renderer.root)).toEqual([])

    // Resolve request #2 with 20 items so Next page is enabled
    const page1Products = Array.from({ length: 20 }, (_, i) => ({
      id: i + 1,
      name: `Latte #${i + 1}`,
      price: 4.5,
      stock: 10,
    }))
    await act(async () => {
      tracker.requests[1].deferred.resolve({
        data: page1Products,
        headers: { 'x-has-more': 'true', 'x-next-cursor': 'cursor-page-2' },
      })
      await flushPromises()
    })
    expect(getAlertTexts(renderer.root)).toEqual([])

    // Click Next to start request #3, then trigger a fallback socket reload (request #4) while #3 is pending
    await act(async () => {
      findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })
    expect(tracker.requests).toHaveLength(3)
    expect(tracker.requests[2].signal?.aborted).toBe(false)

    await act(async () => {
      for (const listener of socketListeners.stock_update ?? []) {
        listener()
      }
      await flushPromises()
    })
    expect(tracker.requests).toHaveLength(4)
    expect(tracker.requests[2].signal?.aborted).toBe(true)
    expect(prevAbortedAtCallStart).toBe(true)
    expect(tracker.requests[3].signal?.aborted).toBe(false)
    expect(getAlertTexts(renderer.root)).toEqual([])

    // Unmount while request #4 is pending -> aborts #4 with no errors
    await act(async () => {
      renderer.unmount()
      await flushPromises()
    })
    expect(tracker.requests[3].signal?.aborted).toBe(true)
    expect(mockToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ variant: 'destructive' })
    )
  })

  it('Orders: aborts /orders/ and /inventory/ independently on filter/search changes and aborts both on unmount', async () => {
    jest.useFakeTimers()
    const ordersTracker = createSignalTrackingMock()
    const productsTracker = createSignalTrackingMock()
    let ordersPrevAbortedBeforeStart = false
    let productsPrevAbortedBeforeStart = false

    mockApi.get.mockImplementation((url: string, config?: RequestConfig) => {
      if (url === '/orders/') {
        if (ordersTracker.requests.length > 0) {
          ordersPrevAbortedBeforeStart = Boolean(
            ordersTracker.requests[ordersTracker.requests.length - 1].signal
              ?.aborted
          )
        }
        return ordersTracker.handler(url, config)
      }
      if (url === '/inventory/') {
        if (productsTracker.requests.length > 0) {
          productsPrevAbortedBeforeStart = Boolean(
            productsTracker.requests[productsTracker.requests.length - 1].signal
              ?.aborted
          )
        }
        return productsTracker.handler(url, config)
      }
      return Promise.resolve({ data: [] })
    })

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Orders />)
      await flushPromises()
    })

    expect(ordersTracker.requests).toHaveLength(1)
    expect(productsTracker.requests).toHaveLength(1)
    expect(ordersTracker.requests[0].signal).toBeInstanceOf(AbortSignal)
    expect(productsTracker.requests[0].signal).toBeInstanceOf(AbortSignal)

    // Changing status filter aborts ONLY the pending /orders/ fetch, NOT /inventory/
    const statusSelect = renderer.root.findByProps({
      id: 'orders-status-filter',
    })
    await act(async () => {
      statusSelect.props.onChange({ target: { value: 'pending' } })
      await flushPromises()
    })

    expect(ordersTracker.requests).toHaveLength(2)
    expect(ordersTracker.requests[0].signal?.aborted).toBe(true)
    expect(ordersPrevAbortedBeforeStart).toBe(true)
    expect(ordersTracker.requests[1].signal?.aborted).toBe(false)
    // Product catalog fetch remains active and unaffected
    expect(productsTracker.requests).toHaveLength(1)
    expect(productsTracker.requests[0].signal?.aborted).toBe(false)

    // Searching products aborts ONLY the pending /inventory/ fetch, NOT /orders/
    const productSearch = renderer.root.findByProps({
      id: 'order-product-search',
    })
    await act(async () => {
      productSearch.props.onChange({ target: { value: 'mocha' } })
    })
    await act(async () => {
      jest.advanceTimersByTime(300)
      await flushPromises()
    })

    expect(productsTracker.requests).toHaveLength(2)
    expect(productsTracker.requests[0].signal?.aborted).toBe(true)
    expect(productsPrevAbortedBeforeStart).toBe(true)
    expect(productsTracker.requests[1].signal?.aborted).toBe(false)
    // Orders fetch remains active and unaffected
    expect(ordersTracker.requests[1].signal?.aborted).toBe(false)
    expect(getAlertTexts(renderer.root)).toEqual([])
    expect(mockToast).not.toHaveBeenCalled()

    // Unmounting aborts both active requests without triggering error banners or toasts
    await act(async () => {
      renderer.unmount()
      await flushPromises()
    })
    expect(ordersTracker.requests[1].signal?.aborted).toBe(true)
    expect(productsTracker.requests[1].signal?.aborted).toBe(true)
    expect(mockToast).not.toHaveBeenCalled()
  })

  it('Users: aborts superseded /users/ request on pagination and aborts active request on unmount with no error toast', async () => {
    const tracker = createSignalTrackingMock()
    let prevAbortedBeforeStart = false

    mockApi.get.mockImplementation((url: string, config?: RequestConfig) => {
      if (tracker.requests.length > 0) {
        prevAbortedBeforeStart = Boolean(
          tracker.requests[tracker.requests.length - 1].signal?.aborted
        )
      }
      return tracker.handler(url, config)
    })

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Users />)
      await flushPromises()
    })

    expect(tracker.requests).toHaveLength(1)
    expect(tracker.requests[0].url).toBe('/users/')
    expect(tracker.requests[0].signal).toBeInstanceOf(AbortSignal)

    // Resolve page 1 with 20 users and x-has-more so Next is enabled
    const page1Users = Array.from({ length: 20 }, (_, i) => ({
      id: i + 1,
      username: `user-${i + 1}`,
      is_manager: i === 0,
    }))
    await act(async () => {
      tracker.requests[0].deferred.resolve({
        data: page1Users,
        headers: {
          'x-has-more': 'true',
          'x-next-cursor': 'cursor-users-page-2',
        },
      })
      await flushPromises()
    })

    // Click Next (request #2 starts), then immediately click Previous while #2 is still pending -> aborts #2 before #3 starts
    await act(async () => {
      findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })
    expect(tracker.requests).toHaveLength(2)
    expect(tracker.requests[1].signal?.aborted).toBe(false)

    await act(async () => {
      findButtonByText(renderer.root, 'Previous').props.onClick()
      await flushPromises()
    })
    expect(tracker.requests).toHaveLength(3)
    expect(tracker.requests[1].signal?.aborted).toBe(true)
    expect(prevAbortedBeforeStart).toBe(true)
    expect(tracker.requests[2].signal?.aborted).toBe(false)
    expect(getAlertTexts(renderer.root)).toEqual([])
    expect(mockToast).not.toHaveBeenCalled()

    // Unmount while request #3 is pending -> aborts #3 with no destructive toast
    await act(async () => {
      renderer.unmount()
      await flushPromises()
    })
    expect(tracker.requests[2].signal?.aborted).toBe(true)
    expect(mockToast).not.toHaveBeenCalled()
  })

  it('OrderDetailModal: aborts /orders/{id} when switching orders, closing modal, or unmounting', async () => {
    const tracker = createSignalTrackingMock()
    let prevAbortedBeforeStart = false

    mockApi.get.mockImplementation((url: string, config?: RequestConfig) => {
      if (tracker.requests.length > 0) {
        prevAbortedBeforeStart = Boolean(
          tracker.requests[tracker.requests.length - 1].signal?.aborted
        )
      }
      return tracker.handler(url, config)
    })

    const order1 = {
      id: 101,
      status: 'pending' as const,
      created_at: '2026-11-18T12:00:00Z',
      total_price: 5.0,
      item_count: 1,
    }
    const order2 = {
      id: 202,
      status: 'in_progress' as const,
      created_at: '2026-11-18T12:05:00Z',
      total_price: 8.5,
      item_count: 2,
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(
        <OrderDetailModal order={order1} onClose={jest.fn()} />
      )
      await flushPromises()
    })

    expect(tracker.requests).toHaveLength(1)
    expect(tracker.requests[0].url).toBe('/orders/101')
    expect(tracker.requests[0].signal).toBeInstanceOf(AbortSignal)
    expect(tracker.requests[0].signal?.aborted).toBe(false)

    // Switch to order #202 while #101 is still pending -> aborts #101 before #202 starts
    await act(async () => {
      renderer.update(<OrderDetailModal order={order2} onClose={jest.fn()} />)
      await flushPromises()
    })

    expect(tracker.requests).toHaveLength(2)
    expect(tracker.requests[0].signal?.aborted).toBe(true)
    expect(prevAbortedBeforeStart).toBe(true)
    expect(tracker.requests[1].url).toBe('/orders/202')
    expect(tracker.requests[1].signal?.aborted).toBe(false)
    expect(getAlertTexts(renderer.root)).toEqual([])

    // Closing modal (order=null) while #202 is pending aborts #202
    await act(async () => {
      renderer.update(<OrderDetailModal order={null} onClose={jest.fn()} />)
      await flushPromises()
    })
    expect(tracker.requests[1].signal?.aborted).toBe(true)

    // Reopen order #101 and unmount while pending -> aborts #101 cleanly
    await act(async () => {
      renderer.update(<OrderDetailModal order={order1} onClose={jest.fn()} />)
      await flushPromises()
    })
    expect(tracker.requests).toHaveLength(3)
    expect(tracker.requests[2].signal?.aborted).toBe(false)

    await act(async () => {
      renderer.unmount()
      await flushPromises()
    })
    expect(tracker.requests[2].signal?.aborted).toBe(true)
  })

  it('Reports: aborts superseded /reports/{tab} request on tab switch, cached tab return, pagination, and unmount with no error banner', async () => {
    const tracker = createSignalTrackingMock()
    let prevAbortedBeforeStart = false

    mockApi.get.mockImplementation((url: string, config?: RequestConfig) => {
      if (tracker.requests.length > 0) {
        prevAbortedBeforeStart = Boolean(
          tracker.requests[tracker.requests.length - 1].signal?.aborted
        )
      }
      return tracker.handler(url, config)
    })

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Reports />)
      await flushPromises()
    })

    expect(tracker.requests).toHaveLength(1)
    expect(tracker.requests[0].url).toBe('/reports/daily')
    expect(tracker.requests[0].signal).toBeInstanceOf(AbortSignal)
    expect(tracker.requests[0].signal?.aborted).toBe(false)

    // Rapid tab switch Daily -> Weekly while /reports/daily is still pending aborts #1 before #2 starts
    await act(async () => {
      findButtonByText(renderer.root, 'Weekly').props.onClick()
      await flushPromises()
    })

    expect(tracker.requests).toHaveLength(2)
    expect(tracker.requests[0].signal?.aborted).toBe(true)
    expect(prevAbortedBeforeStart).toBe(true)
    expect(tracker.requests[1].url).toBe('/reports/weekly')
    expect(tracker.requests[1].signal?.aborted).toBe(false)
    expect(getAlertTexts(renderer.root)).toEqual([])

    // Resolve Weekly page 1 with x-has-more and x-next-cursor so Weekly page 1 is cached and Next is enabled
    const weeklyPage1 = Array.from({ length: 20 }, (_, i) => ({
      id: i + 1,
      report_type: 'weekly',
      total_sales: 100 + i,
      created_at: '2026-11-18T12:00:00Z',
    }))
    await act(async () => {
      tracker.requests[1].deferred.resolve({
        data: weeklyPage1,
        headers: {
          'x-has-more': 'true',
          'x-next-cursor': '2026-11-01',
        },
      })
      await flushPromises()
    })
    expect(getAlertTexts(renderer.root)).toEqual([])

    // Switch to Monthly (starts request #3), then return to cached Weekly while Monthly is in flight
    await act(async () => {
      findButtonByText(renderer.root, 'Monthly').props.onClick()
      await flushPromises()
    })
    expect(tracker.requests).toHaveLength(3)
    expect(tracker.requests[2].url).toBe('/reports/monthly')
    expect(tracker.requests[2].signal?.aborted).toBe(false)

    await act(async () => {
      findButtonByText(renderer.root, 'Weekly').props.onClick()
      await flushPromises()
    })
    // Switching back to cached Weekly aborts in-flight Monthly request and issues no duplicate fetch
    expect(tracker.requests).toHaveLength(3)
    expect(tracker.requests[2].signal?.aborted).toBe(true)
    expect(getAlertTexts(renderer.root)).toEqual([])
    expect(getText(renderer.root)).toContain('$100.00')

    // Click Next on Weekly (request #4), then immediately click Previous (cached page 1 -> aborts #4 without new fetch)
    await act(async () => {
      findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })
    expect(tracker.requests).toHaveLength(4)
    expect(tracker.requests[3].url).toBe('/reports/weekly')
    expect(tracker.requests[3].signal?.aborted).toBe(false)

    await act(async () => {
      findButtonByText(renderer.root, 'Previous').props.onClick()
      await flushPromises()
    })
    expect(tracker.requests).toHaveLength(4)
    expect(tracker.requests[3].signal?.aborted).toBe(true)
    expect(getAlertTexts(renderer.root)).toEqual([])

    // Switch back to Daily (uncached -> request #5) and unmount while pending -> aborts #5 cleanly
    await act(async () => {
      findButtonByText(renderer.root, 'Daily').props.onClick()
      await flushPromises()
    })
    expect(tracker.requests).toHaveLength(5)
    expect(tracker.requests[4].url).toBe('/reports/daily')
    expect(tracker.requests[4].signal?.aborted).toBe(false)

    await act(async () => {
      renderer.unmount()
      await flushPromises()
    })
    expect(tracker.requests[4].signal?.aborted).toBe(true)
  })

  it('Dashboard: aborts superseded /dashboard/summary request on refresh, retry, order mutation, socket reload, and unmount with no error banner', async () => {
    jest.useFakeTimers()
    const summaryTracker = createSignalTrackingMock()
    let prevAbortedBeforeStart = false

    mockApi.get.mockImplementation((url: string, config?: RequestConfig) => {
      if (url === '/dashboard/summary') {
        if (summaryTracker.requests.length > 0) {
          prevAbortedBeforeStart = Boolean(
            summaryTracker.requests[summaryTracker.requests.length - 1].signal
              ?.aborted
          )
        }
        return summaryTracker.handler(url, config)
      }
      if (url === '/orders/101') {
        return Promise.resolve({
          data: {
            id: 101,
            status: 'pending',
            created_at: '2026-11-18T12:00:00Z',
            total_price: 12.5,
            items: [],
          },
        })
      }
      return Promise.resolve({ data: [] })
    })

    mockApi.put.mockResolvedValue({
      data: {
        id: 101,
        status: 'in_progress',
        created_at: '2026-11-18T12:00:00Z',
        total_price: 12.5,
        items: [],
      },
    })

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Dashboard />)
      await flushPromises()
    })

    expect(summaryTracker.requests).toHaveLength(1)
    expect(summaryTracker.requests[0].url).toBe('/dashboard/summary')
    expect(summaryTracker.requests[0].signal).toBeInstanceOf(AbortSignal)
    expect(summaryTracker.requests[0].signal?.aborted).toBe(false)

    // Clicking Refresh while request #1 is pending aborts #1 before #2 starts without showing an error banner
    await act(async () => {
      findButtonByText(renderer.root, 'Refresh').props.onClick()
      await flushPromises()
    })

    expect(summaryTracker.requests).toHaveLength(2)
    expect(summaryTracker.requests[0].signal?.aborted).toBe(true)
    expect(prevAbortedBeforeStart).toBe(true)
    expect(summaryTracker.requests[1].signal?.aborted).toBe(false)
    expect(getAlertTexts(renderer.root)).toEqual([])

    // Reject #2 with a server error so Retry button is rendered, then trigger Retry (#3) and supersede with Refresh (#4)
    await act(async () => {
      summaryTracker.requests[1].deferred.reject({
        response: { status: 500, data: { detail: 'Summary temporarily down' } },
      })
      await flushPromises()
    })
    expect(getAlertTexts(renderer.root)).toEqual([
      expect.stringContaining('Summary temporarily down'),
    ])

    await act(async () => {
      findButtonByText(renderer.root, 'Retry').props.onClick()
      await flushPromises()
    })
    expect(summaryTracker.requests).toHaveLength(3)
    expect(summaryTracker.requests[2].signal?.aborted).toBe(false)

    await act(async () => {
      findButtonByText(renderer.root, 'Refresh').props.onClick()
      await flushPromises()
    })
    expect(summaryTracker.requests).toHaveLength(4)
    expect(summaryTracker.requests[2].signal?.aborted).toBe(true)
    expect(prevAbortedBeforeStart).toBe(true)
    expect(summaryTracker.requests[3].signal?.aborted).toBe(false)
    expect(getAlertTexts(renderer.root)).toEqual([])

    // Resolve #4 with summary containing order #101
    await act(async () => {
      summaryTracker.requests[3].deferred.resolve({
        data: {
          totalSales: 12.5,
          recentOrders: [
            {
              id: 101,
              status: 'pending',
              created_at: '2026-11-18T12:00:00Z',
              total_price: 12.5,
            },
          ],
        },
      })
      await flushPromises()
    })
    expect(getText(renderer.root)).toContain('$12.50')

    // Open OrderDetailModal and update status (reconciles in-place without redundant summary reload)
    await act(async () => {
      findButtonByText(renderer.root, 'View order #101').props.onClick()
      await flushPromises()
    })
    const modal = renderer.root.findByType(OrderDetailModal)
    let updatePromise!: Promise<unknown>
    await act(async () => {
      updatePromise = modal.props.onUpdateStatus(101, 'in_progress')
      await flushPromises()
    })
    await act(async () => {
      await updatePromise
    })
    expect(summaryTracker.requests).toHaveLength(4)

    // Trigger summary reload #5 via Refresh, then supersede with fallback Socket.IO reload (#6)
    await act(async () => {
      findButtonByText(renderer.root, 'Refresh').props.onClick()
      await flushPromises()
    })
    expect(summaryTracker.requests).toHaveLength(5)
    expect(summaryTracker.requests[4].signal?.aborted).toBe(false)

    // Emit incomplete Socket.IO order_updated event and advance past debounce -> aborts #5 before #6 starts
    await act(async () => {
      for (const listener of socketListeners.order_updated ?? []) {
        listener({ id: 999 })
      }
      jest.advanceTimersByTime(300)
      await flushPromises()
    })

    expect(summaryTracker.requests).toHaveLength(6)
    expect(summaryTracker.requests[4].signal?.aborted).toBe(true)
    expect(prevAbortedBeforeStart).toBe(true)
    expect(summaryTracker.requests[5].signal?.aborted).toBe(false)
    expect(getAlertTexts(renderer.root)).toEqual([])

    // Unmount while #6 is pending -> aborts #6 cleanly without error banners
    await act(async () => {
      renderer.unmount()
      await flushPromises()
    })
    expect(summaryTracker.requests[5].signal?.aborted).toBe(true)
  })
})
