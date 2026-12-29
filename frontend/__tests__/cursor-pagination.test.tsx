import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'

const mockUser = { sub: 'manager', is_manager: true }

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

jest.mock('../hooks/useAuth', () => ({
  useAuth: () => mockUser,
}))

jest.mock('next/router', () => ({
  useRouter: () => ({
    push: jest.fn(),
    replace: jest.fn(),
    pathname: '/orders',
  }),
}))

const socketListeners = new Map<string, Set<(payload: unknown) => void>>()
const mockSocket = {
  connected: true,
  on: (event: string, listener: (payload: unknown) => void) => {
    if (!socketListeners.has(event)) {
      socketListeners.set(event, new Set())
    }
    socketListeners.get(event)!.add(listener)
  },
  off: (event: string, listener: (payload: unknown) => void) => {
    socketListeners.get(event)?.delete(listener)
  },
}

const emitSocketEvent = (event: string, payload: unknown) => {
  socketListeners.get(event)?.forEach((listener) => listener(payload))
}

jest.mock('../hooks/useSocket', () => ({
  detachSocketListener: (
    socket: typeof mockSocket,
    event: string,
    listener: (payload: unknown) => void
  ) => {
    socket.off(event, listener)
  },
  useSocket: (
    onReady?: (socket: typeof mockSocket) => (() => void) | void,
    enabled = true
  ) => {
    React.useEffect(() => {
      if (!enabled || !onReady) return
      return onReady(mockSocket)
    }, [enabled, onReady])
    return enabled ? mockSocket : null
  },
  useSocketStatus: () => ({
    status: 'connected' as const,
    reconnectNow: jest.fn(),
  }),
}))

jest.mock('../components/ui/use-toast', () => ({
  toast: jest.fn(),
}))

import Orders from '../pages/orders'
import Reports from '../pages/reports'
import Users from '../pages/users'

const flushPromises = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

const findButtonByText = (
  root: TestRenderer.ReactTestInstance,
  label: string
) => {
  const match = root.findAllByType('button').find((node) => {
    const text = node.children
      .map((child) => (typeof child === 'string' ? child : ''))
      .join('')
      .trim()
    return text === label
  })
  if (!match) {
    throw new Error(`Button "${label}" not found`)
  }
  return match
}

describe('Cursor-stack pagination on Orders and Reports pages', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    socketListeners.clear()
  })

  test('Orders navigates 3 pages forward and back using cursor stack and resets on filter or page size changes', async () => {
    const pages: Record<
      string,
      {
        data: { id: number; status: string; created_at: string }[]
        hasMore: boolean
        nextCursor?: string
      }
    > = {
      root: {
        data: [
          { id: 30, status: 'pending', created_at: '2026-11-18T12:00:00Z' },
          { id: 29, status: 'completed', created_at: '2026-11-18T11:00:00Z' },
        ],
        hasMore: true,
        nextCursor: 'cursor-p2',
      },
      'cursor-p2': {
        data: [
          { id: 28, status: 'pending', created_at: '2026-11-18T10:00:00Z' },
          { id: 27, status: 'completed', created_at: '2026-11-18T09:00:00Z' },
        ],
        hasMore: true,
        nextCursor: 'cursor-p3',
      },
      'cursor-p3': {
        data: [
          { id: 26, status: 'pending', created_at: '2026-11-18T08:00:00Z' },
        ],
        hasMore: false,
      },
    }

    mockApi.get.mockImplementation(
      (
        url: string,
        cfg?: { params?: { limit?: number; cursor?: string; status?: string } }
      ) => {
        if (url === '/inventory/') {
          return Promise.resolve({ data: [] })
        }
        if (url === '/orders/') {
          const key = cfg?.params?.cursor ?? 'root'
          const page = pages[key]
          return Promise.resolve({
            data: page.data,
            headers: {
              'x-has-more': String(page.hasMore),
              ...(page.nextCursor ? { 'x-next-cursor': page.nextCursor } : {}),
            },
          })
        }
        return Promise.resolve({ data: [] })
      }
    )

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Orders />)
      await flushPromises()
    })

    // Page 1 sends no cursor and no offset
    expect(mockApi.get).toHaveBeenCalledWith('/orders/', {
      params: { limit: 20 },
      signal: expect.any(AbortSignal),
    })

    // Next -> Page 2 uses cursor-p2
    await act(async () => {
      findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })
    expect(mockApi.get).toHaveBeenLastCalledWith('/orders/', {
      params: { limit: 20, cursor: 'cursor-p2' },
      signal: expect.any(AbortSignal),
    })

    // Next -> Page 3 uses cursor-p3 and disables Next
    await act(async () => {
      findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })
    expect(mockApi.get).toHaveBeenLastCalledWith('/orders/', {
      params: { limit: 20, cursor: 'cursor-p3' },
      signal: expect.any(AbortSignal),
    })
    expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(true)

    // Previous -> Page 2 pops stack back to cursor-p2
    await act(async () => {
      findButtonByText(renderer.root, 'Previous').props.onClick()
      await flushPromises()
    })
    expect(mockApi.get).toHaveBeenLastCalledWith('/orders/', {
      params: { limit: 20, cursor: 'cursor-p2' },
      signal: expect.any(AbortSignal),
    })

    // Changing page size resets cursor stack back to Page 1 (no cursor)
    const pageSizeSelect = renderer.root.findByProps({
      id: 'orders-page-size',
    })
    await act(async () => {
      pageSizeSelect.props.onChange({ target: { value: '50' } })
      await flushPromises()
    })
    expect(mockApi.get).toHaveBeenLastCalledWith('/orders/', {
      params: { limit: 50 },
      signal: expect.any(AbortSignal),
    })

    // Advance to Page 2 again, then change date filter -> resets cursor stack
    await act(async () => {
      findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })
    expect(mockApi.get).toHaveBeenLastCalledWith('/orders/', {
      params: { limit: 50, cursor: 'cursor-p2' },
      signal: expect.any(AbortSignal),
    })

    const dateInput = renderer.root.findByProps({ id: 'orders-date-filter' })
    await act(async () => {
      dateInput.props.onChange({ target: { value: '2026-11-18' } })
      await flushPromises()
    })
    expect(mockApi.get).toHaveBeenLastCalledWith('/orders/', {
      params: { limit: 50, date_filter: '2026-11-18' },
      signal: expect.any(AbortSignal),
    })

    renderer.unmount()
  })

  test('Reports navigates 3 pages forward and back using per-tab before_date cursor stack', async () => {
    mockApi.get.mockImplementation(
      (url: string, cfg?: { params?: { before_date?: string } }) => {
        if (url === '/reports/daily') {
          const beforeDate = cfg?.params?.before_date
          if (!beforeDate) {
            return Promise.resolve({
              data: [
                {
                  id: 101,
                  report_type: 'daily',
                  total_sales: 50,
                  created_at: '2026-11-20T00:00:00Z',
                },
              ],
              headers: {
                'x-has-more': 'true',
                'x-next-cursor': '2026-11-20',
              },
            })
          }
          if (beforeDate === '2026-11-20') {
            return Promise.resolve({
              data: [
                {
                  id: 102,
                  report_type: 'daily',
                  total_sales: 40,
                  created_at: '2026-11-10T00:00:00Z',
                },
              ],
              headers: {
                'x-has-more': 'true',
                'x-next-cursor': '2026-11-10',
              },
            })
          }
          return Promise.resolve({
            data: [
              {
                id: 103,
                report_type: 'daily',
                total_sales: 30,
                created_at: '2026-11-01T00:00:00Z',
              },
            ],
            headers: { 'x-has-more': 'false' },
          })
        }
        return Promise.resolve({
          data: [],
          headers: { 'x-has-more': 'false' },
        })
      }
    )

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Reports />)
      await flushPromises()
    })

    expect(mockApi.get).toHaveBeenLastCalledWith(
      '/reports/daily',
      expect.objectContaining({ params: { limit: 20 } })
    )

    // Page 1 -> Page 2 (before_date: 2026-11-20)
    await act(async () => {
      findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })
    expect(mockApi.get).toHaveBeenLastCalledWith(
      '/reports/daily',
      expect.objectContaining({
        params: { limit: 20, before_date: '2026-11-20' },
      })
    )

    // Page 2 -> Page 3 (before_date: 2026-11-10)
    await act(async () => {
      findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })
    expect(mockApi.get).toHaveBeenLastCalledWith(
      '/reports/daily',
      expect.objectContaining({
        params: { limit: 20, before_date: '2026-11-10' },
      })
    )
    expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(true)

    // Page 3 -> Page 2 (pops back to 2026-11-20)
    await act(async () => {
      findButtonByText(renderer.root, 'Previous').props.onClick()
      await flushPromises()
    })
    expect(mockApi.get).toHaveBeenLastCalledWith(
      '/reports/daily',
      expect.objectContaining({
        params: { limit: 20, before_date: '2026-11-20' },
      })
    )

    // Switching to Weekly tab starts cleanly at page 1 with no before_date
    await act(async () => {
      findButtonByText(renderer.root, 'Weekly').props.onClick({})
      await flushPromises()
    })
    expect(mockApi.get).toHaveBeenLastCalledWith(
      '/reports/weekly',
      expect.objectContaining({ params: { limit: 20 } })
    )

    renderer.unmount()
  })

  test('Users navigates 3 pages forward and back using cursor stack without sending offset', async () => {
    const pages: Record<
      string,
      {
        data: { id: number; username: string; is_manager: boolean }[]
        hasMore: boolean
        nextCursor?: string
      }
    > = {
      root: {
        data: [
          { id: 1, username: 'manager', is_manager: true },
          { id: 2, username: 'barista_1', is_manager: false },
        ],
        hasMore: true,
        nextCursor: 'user-cursor-p2',
      },
      'user-cursor-p2': {
        data: [
          { id: 3, username: 'barista_2', is_manager: false },
          { id: 4, username: 'barista_3', is_manager: false },
        ],
        hasMore: true,
        nextCursor: 'user-cursor-p3',
      },
      'user-cursor-p3': {
        data: [{ id: 5, username: 'barista_4', is_manager: false }],
        hasMore: false,
      },
    }

    mockApi.get.mockImplementation(
      (url: string, cfg?: { params?: { limit?: number; cursor?: string } }) => {
        if (url === '/users/') {
          const key = cfg?.params?.cursor ?? 'root'
          const page = pages[key]
          return Promise.resolve({
            data: page.data,
            headers: {
              'x-has-more': String(page.hasMore),
              ...(page.nextCursor ? { 'x-next-cursor': page.nextCursor } : {}),
            },
          })
        }
        return Promise.resolve({ data: [] })
      }
    )

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Users />)
      await flushPromises()
    })

    // Page 1 sends only limit (no cursor, no offset)
    expect(mockApi.get).toHaveBeenCalledWith('/users/', {
      params: { limit: 20 },
      signal: expect.any(AbortSignal),
    })
    expect(findButtonByText(renderer.root, 'Previous').props.disabled).toBe(
      true
    )
    expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(false)

    // Next -> Page 2 uses user-cursor-p2
    await act(async () => {
      await findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })
    expect(mockApi.get).toHaveBeenLastCalledWith('/users/', {
      params: { limit: 20, cursor: 'user-cursor-p2' },
      signal: expect.any(AbortSignal),
    })

    // Next -> Page 3 uses user-cursor-p3 and disables Next
    await act(async () => {
      await findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })
    expect(mockApi.get).toHaveBeenLastCalledWith('/users/', {
      params: { limit: 20, cursor: 'user-cursor-p3' },
      signal: expect.any(AbortSignal),
    })
    expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(true)

    // Previous -> Page 2 pops stack back to user-cursor-p2
    await act(async () => {
      findButtonByText(renderer.root, 'Previous').props.onClick()
      await flushPromises()
    })
    expect(mockApi.get).toHaveBeenLastCalledWith('/users/', {
      params: { limit: 20, cursor: 'user-cursor-p2' },
      signal: expect.any(AbortSignal),
    })

    // Previous -> Page 1 pops stack back to root (no cursor)
    await act(async () => {
      findButtonByText(renderer.root, 'Previous').props.onClick()
      await flushPromises()
    })
    expect(mockApi.get).toHaveBeenLastCalledWith('/users/', {
      params: { limit: 20 },
      signal: expect.any(AbortSignal),
    })
    expect(findButtonByText(renderer.root, 'Previous').props.disabled).toBe(
      true
    )

    renderer.unmount()
  })

  test('Orders reloads page 1 and advances after a live insert on a single full page', async () => {
    const makeOrders = (startId: number, count: number) =>
      Array.from({ length: count }, (_, idx) => {
        const id = startId - idx
        return {
          id,
          status: 'pending',
          created_at: `2026-11-18T12:${String(59 - idx).padStart(2, '0')}:00Z`,
        }
      })

    const initialPage1 = makeOrders(20, 20)
    const refreshedPage1 = [
      { id: 21, status: 'pending', created_at: '2026-11-18T13:00:00Z' },
      ...initialPage1.slice(0, 19),
    ]
    const displacedOrder = initialPage1[19]

    let rootFetchCount = 0
    mockApi.get.mockImplementation(
      (url: string, cfg?: { params?: { limit?: number; cursor?: string } }) => {
        if (url === '/inventory/') {
          return Promise.resolve({ data: [] })
        }
        if (url === '/orders/') {
          const cursor = cfg?.params?.cursor
          if (!cursor) {
            rootFetchCount += 1
            if (rootFetchCount === 1) {
              return Promise.resolve({
                data: initialPage1,
                headers: { 'x-has-more': 'false' },
              })
            }
            return Promise.resolve({
              data: refreshedPage1,
              headers: {
                'x-has-more': 'true',
                'x-next-cursor': 'cursor-after-2',
              },
            })
          }
          if (cursor === 'cursor-after-2') {
            return Promise.resolve({
              data: [displacedOrder],
              headers: { 'x-has-more': 'false' },
            })
          }
        }
        return Promise.resolve({ data: [] })
      }
    )

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Orders />)
      await flushPromises()
    })

    expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(true)

    // Live order arrives on full page 1 -> enables Next with null nextCursor
    await act(async () => {
      emitSocketEvent('new_order', {
        id: 21,
        status: 'pending',
        created_at: '2026-11-18T13:00:00Z',
      })
    })
    expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(false)

    // Clicking Next reloads page 1 to obtain a server cursor, then advances to page 2
    await act(async () => {
      await findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })

    const orderCalls = mockApi.get.mock.calls.filter(
      ([url]) => url === '/orders/'
    )
    expect(orderCalls).toHaveLength(3)
    expect(orderCalls[1][1]).toEqual({
      params: { limit: 20 },
      signal: expect.any(AbortSignal),
    })
    expect(orderCalls[2][1]).toEqual({
      params: { limit: 20, cursor: 'cursor-after-2' },
      signal: expect.any(AbortSignal),
    })
    expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(true)
    expect(findButtonByText(renderer.root, 'Previous').props.disabled).toBe(
      false
    )

    renderer.unmount()
  })

  test('Orders clears stale nextCursor on multi-page live insert so displaced order is not skipped', async () => {
    const makeOrders = (startId: number, count: number) =>
      Array.from({ length: count }, (_, idx) => {
        const id = startId - idx
        return {
          id,
          status: 'pending',
          created_at: `2026-11-18T12:${String(59 - idx).padStart(2, '0')}:00Z`,
        }
      })

    const initialPage1 = makeOrders(25, 20) // ids 25..6
    const refreshedPage1 = [
      { id: 26, status: 'pending', created_at: '2026-11-18T13:00:00Z' },
      ...initialPage1.slice(0, 19), // ids 25..7
    ]
    const displacedOrder = initialPage1[19] // id 6

    let rootFetchCount = 0
    mockApi.get.mockImplementation(
      (url: string, cfg?: { params?: { limit?: number; cursor?: string } }) => {
        if (url === '/inventory/') {
          return Promise.resolve({ data: [] })
        }
        if (url === '/orders/') {
          const cursor = cfg?.params?.cursor
          if (!cursor) {
            rootFetchCount += 1
            if (rootFetchCount === 1) {
              return Promise.resolve({
                data: initialPage1,
                headers: {
                  'x-has-more': 'true',
                  'x-next-cursor': 'cursor-stale-after-6',
                },
              })
            }
            return Promise.resolve({
              data: refreshedPage1,
              headers: {
                'x-has-more': 'true',
                'x-next-cursor': 'cursor-fresh-after-7',
              },
            })
          }
          if (cursor === 'cursor-fresh-after-7') {
            return Promise.resolve({
              data: [
                displacedOrder,
                {
                  id: 5,
                  status: 'pending',
                  created_at: '2026-11-18T11:00:00Z',
                },
              ],
              headers: { 'x-has-more': 'false' },
            })
          }
        }
        return Promise.resolve({ data: [] })
      }
    )

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Orders />)
      await flushPromises()
    })

    // Live insert trims id 6 off page 1 and invalidates cursor-stale-after-6
    await act(async () => {
      emitSocketEvent('new_order', {
        id: 26,
        status: 'pending',
        created_at: '2026-11-18T13:00:00Z',
      })
    })

    await act(async () => {
      await findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })

    const orderCalls = mockApi.get.mock.calls.filter(
      ([url]) => url === '/orders/'
    )
    expect(orderCalls).toHaveLength(3)
    expect(
      orderCalls.some(
        ([, cfg]) => cfg?.params?.cursor === 'cursor-stale-after-6'
      )
    ).toBe(false)
    expect(orderCalls[1][1]).toEqual({
      params: { limit: 20 },
      signal: expect.any(AbortSignal),
    })
    expect(orderCalls[2][1]).toEqual({
      params: { limit: 20, cursor: 'cursor-fresh-after-7' },
      signal: expect.any(AbortSignal),
    })

    renderer.unmount()
  })

  test('Orders clears stale nextCursor when order_updated or order_cancelled displaces page-1 tail', async () => {
    const makeOrders = (startId: number, count: number, status: string) =>
      Array.from({ length: count }, (_, idx) => {
        const id = startId - idx
        return {
          id,
          status,
          created_at: `2026-11-18T12:${String(59 - idx).padStart(2, '0')}:00Z`,
        }
      })

    const completedPage1 = makeOrders(20, 20, 'completed')
    const cancelledPage1 = makeOrders(20, 20, 'cancelled')
    let completedRootFetches = 0
    let cancelledRootFetches = 0

    mockApi.get.mockImplementation(
      (
        url: string,
        cfg?: { params?: { limit?: number; cursor?: string; status?: string } }
      ) => {
        if (url === '/inventory/') {
          return Promise.resolve({ data: [] })
        }
        if (url === '/orders/') {
          const status = cfg?.params?.status
          const cursor = cfg?.params?.cursor
          if (status === 'completed') {
            if (!cursor) {
              completedRootFetches += 1
              return Promise.resolve({
                data: completedPage1,
                headers: {
                  'x-has-more': 'true',
                  'x-next-cursor':
                    completedRootFetches === 1
                      ? 'cursor-completed-stale'
                      : 'cursor-completed-fresh',
                },
              })
            }
            return Promise.resolve({
              data: [completedPage1[19]],
              headers: { 'x-has-more': 'false' },
            })
          }
          if (status === 'cancelled') {
            if (!cursor) {
              cancelledRootFetches += 1
              return Promise.resolve({
                data: cancelledPage1,
                headers: {
                  'x-has-more': 'true',
                  'x-next-cursor':
                    cancelledRootFetches === 1
                      ? 'cursor-cancelled-stale'
                      : 'cursor-cancelled-fresh',
                },
              })
            }
            return Promise.resolve({
              data: [cancelledPage1[19]],
              headers: { 'x-has-more': 'false' },
            })
          }
          return Promise.resolve({
            data: [],
            headers: { 'x-has-more': 'false' },
          })
        }
        return Promise.resolve({ data: [] })
      }
    )

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Orders />)
      await flushPromises()
    })

    const statusSelect = renderer.root.findByProps({
      id: 'orders-status-filter',
    })

    // Filter to completed orders
    await act(async () => {
      statusSelect.props.onChange({ target: { value: 'completed' } })
      await flushPromises()
    })

    // Remote order transitions into completed and displaces page-1 tail
    await act(async () => {
      emitSocketEvent('order_updated', {
        id: 99,
        status: 'completed',
        created_at: '2026-11-18T13:00:00Z',
      })
    })

    await act(async () => {
      await findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })

    expect(mockApi.get).toHaveBeenLastCalledWith('/orders/', {
      params: {
        limit: 20,
        status: 'completed',
        cursor: 'cursor-completed-fresh',
      },
      signal: expect.any(AbortSignal),
    })

    // Filter to cancelled orders
    await act(async () => {
      statusSelect.props.onChange({ target: { value: 'cancelled' } })
      await flushPromises()
    })

    // Remote order transitions into cancelled and displaces page-1 tail
    await act(async () => {
      emitSocketEvent('order_cancelled', {
        id: 100,
        status: 'cancelled',
        created_at: '2026-11-18T13:05:00Z',
      })
    })

    await act(async () => {
      await findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })

    expect(mockApi.get).toHaveBeenLastCalledWith('/orders/', {
      params: {
        limit: 20,
        status: 'cancelled',
        cursor: 'cursor-cancelled-fresh',
      },
      signal: expect.any(AbortSignal),
    })

    renderer.unmount()
  })

  test('Orders guards Next reloads against overlapping clicks, errors, filter resets, and hasMore=false', async () => {
    const initialPage1 = Array.from({ length: 20 }, (_, idx) => ({
      id: 20 - idx,
      status: 'pending',
      created_at: `2026-11-18T12:${String(59 - idx).padStart(2, '0')}:00Z`,
    }))

    type DeferredResponse = {
      resolve: (value: unknown) => void
      reject: (reason?: unknown) => void
    }
    let pendingReload: DeferredResponse | null = null
    let scenario: 'overlap' | 'error' | 'cancel' | 'no-more' = 'overlap'

    mockApi.get.mockImplementation(
      (
        url: string,
        cfg?: {
          params?: { limit?: number; cursor?: string; status?: string }
          signal?: AbortSignal
        }
      ) => {
        if (url === '/inventory/') {
          return Promise.resolve({ data: [] })
        }
        if (url === '/orders/') {
          if (cfg?.params?.status === 'completed') {
            return Promise.resolve({
              data: [
                {
                  id: 50,
                  status: 'completed',
                  created_at: '2026-11-18T14:00:00Z',
                },
              ],
              headers: {
                'x-has-more': 'true',
                'x-next-cursor': 'cursor-completed-p2',
              },
            })
          }
          if (cfg?.params?.cursor) {
            return Promise.resolve({
              data: [initialPage1[19]],
              headers: { 'x-has-more': 'false' },
            })
          }
          if (scenario === 'overlap' && pendingReload === null) {
            // Initial load
            return Promise.resolve({
              data: initialPage1,
              headers: { 'x-has-more': 'false' },
            })
          }
          if (scenario === 'error') {
            return Promise.reject(new Error('Network error'))
          }
          if (scenario === 'no-more') {
            return Promise.resolve({
              data: initialPage1,
              headers: { 'x-has-more': 'false' },
            })
          }
          return new Promise((resolve, reject) => {
            pendingReload = { resolve, reject }
            cfg?.signal?.addEventListener('abort', () => {
              const err = new Error('canceled')
              err.name = 'CanceledError'
              reject(err)
            })
          })
        }
        return Promise.resolve({ data: [] })
      }
    )

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<Orders />)
      await flushPromises()
    })

    // 1. Overlapping clicks while reload is in flight only trigger one reload
    await act(async () => {
      emitSocketEvent('new_order', {
        id: 21,
        status: 'pending',
        created_at: '2026-11-18T13:00:00Z',
      })
    })
    scenario = 'cancel'
    let firstClick!: Promise<void>
    await act(async () => {
      firstClick = findButtonByText(renderer.root, 'Next').props.onClick()
      // Second rapid click while reload is still in flight
      await findButtonByText(renderer.root, 'Next').props.onClick()
    })

    const callsBeforeFilterReset = mockApi.get.mock.calls.filter(
      ([url]) => url === '/orders/'
    )
    expect(callsBeforeFilterReset).toHaveLength(2)

    // 2. Changing status filter aborts in-flight reload; even though the new filter
    // resolves with hasMore=true and a cursor, the aborted Next click must NOT advance
    const statusSelect = renderer.root.findByProps({
      id: 'orders-status-filter',
    })
    await act(async () => {
      statusSelect.props.onChange({ target: { value: 'completed' } })
      await firstClick
      await flushPromises()
    })

    const callsAfterFilterReset = mockApi.get.mock.calls.filter(
      ([url]) => url === '/orders/'
    )
    expect(
      callsAfterFilterReset.some(
        ([, cfg]) => cfg?.params?.cursor === 'cursor-completed-p2'
      )
    ).toBe(false)

    // 3. Reload returning hasMore=false skips advancing and disables Next
    scenario = 'overlap'
    pendingReload = null
    await act(async () => {
      statusSelect.props.onChange({ target: { value: '' } })
      await flushPromises()
    })
    await act(async () => {
      emitSocketEvent('new_order', {
        id: 22,
        status: 'pending',
        created_at: '2026-11-18T13:10:00Z',
      })
    })
    scenario = 'no-more'
    const countBeforeNoMore = mockApi.get.mock.calls.filter(
      ([url]) => url === '/orders/'
    ).length
    await act(async () => {
      await findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })
    const callsAfterNoMore = mockApi.get.mock.calls.filter(
      ([url]) => url === '/orders/'
    )
    expect(callsAfterNoMore).toHaveLength(countBeforeNoMore + 1)
    expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(true)

    // 4. Reload failing skips advancing
    scenario = 'overlap'
    pendingReload = null
    const dateInput = renderer.root.findByProps({ id: 'orders-date-filter' })
    await act(async () => {
      dateInput.props.onChange({ target: { value: '2026-11-18' } })
      await flushPromises()
    })
    await act(async () => {
      emitSocketEvent('new_order', {
        id: 23,
        status: 'pending',
        created_at: '2026-11-18T13:20:00Z',
      })
    })
    scenario = 'error'
    const countBeforeError = mockApi.get.mock.calls.filter(
      ([url]) => url === '/orders/'
    ).length
    await act(async () => {
      await findButtonByText(renderer.root, 'Next').props.onClick()
      await flushPromises()
    })
    const callsAfterError = mockApi.get.mock.calls.filter(
      ([url]) => url === '/orders/'
    )
    expect(callsAfterError).toHaveLength(countBeforeError + 1)
    expect(callsAfterError[callsAfterError.length - 1][1]?.params?.cursor).toBe(
      undefined
    )

    renderer.unmount()
  })
})
