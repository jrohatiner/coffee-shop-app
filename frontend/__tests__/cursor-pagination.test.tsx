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

jest.mock('../hooks/useSocket', () => ({
  useSocket: () => null,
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
})
