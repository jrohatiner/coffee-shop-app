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

jest.mock('next/router', () => ({
  useRouter: () => ({
    pathname: '/inventory',
    query: {},
    push: jest.fn(() => Promise.resolve(true)),
  }),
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
  id: 'sock-1',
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
  useSocketStatus: () => ({ status: 'connected', reconnectNow: jest.fn() }),
}))

import Inventory, { ProductRow } from '../pages/inventory'
import Orders, { ProductPickerRow } from '../pages/orders'

type ProductFixture = {
  id: number
  name: string
  price: number
  stock: number
}

function makeCatalog(count: number): ProductFixture[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: idx + 1,
    name:
      idx % 3 === 0 ? `Iced Latte #${idx + 1}` : `Espresso Drink #${idx + 1}`,
    price: Number((3.5 + (idx % 5) * 0.25).toFixed(2)),
    stock: 20 + (idx % 10),
  })).sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)
}

function serveInventorySlice(
  catalog: ProductFixture[],
  params?: { limit?: number; offset?: number; cursor?: string; q?: string }
) {
  const limit = params?.limit ?? 20
  const offset = params?.cursor ? Number(params.cursor) : (params?.offset ?? 0)
  const q = (params?.q ?? '').trim().toLowerCase()
  const filtered = q
    ? catalog.filter((p) => p.name.toLowerCase().includes(q))
    : catalog
  const slice = filtered.slice(offset, offset + limit)
  const hasMore = offset + limit < filtered.length
  return {
    data: slice,
    headers: {
      'x-has-more': hasMore ? 'true' : 'false',
      ...(hasMore ? { 'x-next-cursor': String(offset + limit) } : {}),
    },
  }
}

function getText(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === 'string' ? child : getText(child)))
    .join('')
}

function findButtonByLabel(
  root: ReactTestInstance,
  label: string
): ReactTestInstance {
  const btn = root.findAllByType('button').find((b) => {
    const directText = b.children
      .filter((c): c is string => typeof c === 'string')
      .join('')
      .trim()
    return directText === label
  })
  if (!btn) throw new Error(`Button "${label}" not found`)
  return btn
}

async function flushPromises() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
  }
}

describe('Server-side inventory pagination and search on staff pages', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    socketListeners = {}
    mockApi.get.mockReset()
    mockApi.post.mockReset()
    mockApi.put.mockReset()
    mockApi.delete.mockReset()
    mockToast.mockReset()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('/inventory fetches bounded pages with X-Has-More, debounces search with page reset, preserves drafts, and ignores out-of-page stock_update items', async () => {
    const catalog = makeCatalog(25)
    mockApi.get.mockImplementation(
      async (url: string, config?: { params?: Record<string, unknown> }) => {
        if (url === '/inventory/') {
          return serveInventorySlice(
            catalog,
            config?.params as { limit?: number; offset?: number; q?: string }
          )
        }
        throw new Error(`Unexpected GET ${url}`)
      }
    )

    const RowType =
      (ProductRow as unknown as { type?: React.ElementType }).type ?? ProductRow

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Inventory />)
        await flushPromises()
      })

      // Initial request is bounded to limit=20 with no offset or cursor
      expect(mockApi.get).toHaveBeenCalledWith(
        '/inventory/',
        expect.objectContaining({
          params: { limit: 20 },
        })
      )
      expect(renderer.root.findAllByType(RowType)).toHaveLength(20)

      const prevBtn = findButtonByLabel(renderer.root, 'Previous')
      const nextBtn = findButtonByLabel(renderer.root, 'Next')
      expect(prevBtn.props.disabled).toBe(true)
      expect(nextBtn.props.disabled).toBe(false)

      // Make an unsaved draft edit on row 0 before navigating to page 2
      const firstRowId =
        renderer.root.findAllByType(RowType)[0].props.product.id
      await act(async () => {
        renderer.root
          .findAllByType(RowType)[0]
          .findAllByType('input')[0]
          .props.onChange({ target: { value: 'Custom Draft Name' } })
      })

      // Navigate to page 2 -> sends saved X-Next-Cursor and receives remaining 5 items with X-Has-More: false
      await act(async () => {
        nextBtn.props.onClick()
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenLastCalledWith(
        '/inventory/',
        expect.objectContaining({
          params: { limit: 20, cursor: '20' },
        })
      )
      expect(renderer.root.findAllByType(RowType)).toHaveLength(5)
      expect(findButtonByLabel(renderer.root, 'Previous').props.disabled).toBe(
        false
      )
      expect(findButtonByLabel(renderer.root, 'Next').props.disabled).toBe(true)

      // Incoming stock_update updates an on-page item, removes a deleted ID, and does NOT append an unseen/out-of-page item
      const page2First = renderer.root.findAllByType(RowType)[0].props.product
      const page2Second = renderer.root.findAllByType(RowType)[1].props.product
      await act(async () => {
        for (const cb of socketListeners['stock_update'] || []) {
          cb({
            updated: [
              { ...page2First, stock: 99 },
              {
                id: 9999,
                name: 'Unrelated Off-Page Item',
                price: 9.0,
                stock: 5,
              },
            ],
            deleted_ids: [page2Second.id],
          })
        }
        await flushPromises()
      })

      const rowsAfterDelta = renderer.root.findAllByType(RowType)
      expect(rowsAfterDelta).toHaveLength(4)
      expect(rowsAfterDelta[0].props.product.stock).toBe(99)
      expect(rowsAfterDelta.some((r) => r.props.product.id === 9999)).toBe(
        false
      )
      expect(
        rowsAfterDelta.some((r) => r.props.product.id === page2Second.id)
      ).toBe(false)

      // Navigate back to page 1 -> pops cursor stack back to root and preserves unsaved draft for firstRowId
      await act(async () => {
        findButtonByLabel(renderer.root, 'Previous').props.onClick()
        await flushPromises()
      })
      expect(mockApi.get).toHaveBeenLastCalledWith(
        '/inventory/',
        expect.objectContaining({
          params: { limit: 20 },
        })
      )
      const restoredRow = renderer.root
        .findAllByType(RowType)
        .find((r) => r.props.product.id === firstRowId)!
      expect(restoredRow.findAllByType('input')[0].props.value).toBe(
        'Custom Draft Name'
      )

      // Jump back to page 2, then type search query -> debounces and resets cursor stack to page 1 (q: 'latte')
      await act(async () => {
        findButtonByLabel(renderer.root, 'Next').props.onClick()
        await flushPromises()
      })
      expect(mockApi.get).toHaveBeenLastCalledWith(
        '/inventory/',
        expect.objectContaining({
          params: { limit: 20, cursor: '20' },
        })
      )
      const searchInput = renderer.root.find(
        (n) => n.type === 'input' && n.props.id === 'inventory-search'
      )
      await act(async () => {
        searchInput.props.onChange({ target: { value: 'latte' } })
      })
      await act(async () => {
        jest.advanceTimersByTime(300)
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenLastCalledWith(
        '/inventory/',
        expect.objectContaining({
          params: { limit: 20, q: 'latte' },
        })
      )
      const latteRows = renderer.root.findAllByType(RowType)
      expect(latteRows.length).toBeGreaterThan(0)
      expect(
        latteRows.every((r) =>
          r.props.product.name.toLowerCase().includes('latte')
        )
      ).toBe(true)
    } finally {
      renderer?.unmount()
    }
  })

  it('/orders fetches bounded picker slices, preserves cart metadata across search and pagination, and reconciles stock_update without appending out-of-page items', async () => {
    const catalog = makeCatalog(25)
    mockApi.get.mockImplementation(
      async (url: string, config?: { params?: Record<string, unknown> }) => {
        if (url === '/inventory/') {
          return serveInventorySlice(
            catalog,
            config?.params as { limit?: number; offset?: number; q?: string }
          )
        }
        if (url === '/orders/') {
          return { data: [], headers: { 'x-has-more': 'false' } }
        }
        throw new Error(`Unexpected GET ${url}`)
      }
    )

    const PickerRowType =
      (ProductPickerRow as unknown as { type?: React.ElementType }).type ??
      ProductPickerRow

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Orders />)
        await flushPromises()
      })

      // Bounded initial product fetch (limit=20, no offset or cursor)
      expect(mockApi.get).toHaveBeenCalledWith(
        '/inventory/',
        expect.objectContaining({
          params: { limit: 20 },
        })
      )

      // Add first product to cart
      const firstPickerRow = renderer.root.findAllByType(PickerRowType)[0]
      const firstProduct = firstPickerRow.props.product as ProductFixture
      await act(async () => {
        firstPickerRow
          .findByType('input')
          .props.onChange({ target: { value: '2' } })
      })

      expect(
        renderer.root.findByType('ul').findAllByType('li').map(getText)
      ).toEqual([
        `${firstProduct.name} × 2$${(firstProduct.price * 2).toFixed(2)}`,
      ])

      // Click "Load more products" -> sends cursor instead of offset and hides button once X-Has-More is false
      const loadMoreBtn = findButtonByLabel(renderer.root, 'Load more products')
      await act(async () => {
        loadMoreBtn.props.onClick()
        await flushPromises()
      })
      expect(mockApi.get).toHaveBeenCalledWith(
        '/inventory/',
        expect.objectContaining({
          params: { limit: 20, cursor: '20' },
        })
      )

      // Search for "latte" -> resets cursor and replaces picker slice with matching items while keeping firstProduct visible in CartSummary!
      const searchInput = renderer.root.find(
        (n) => n.type === 'input' && n.props.id === 'order-product-search'
      )
      await act(async () => {
        searchInput.props.onChange({ target: { value: 'latte' } })
      })
      await act(async () => {
        jest.advanceTimersByTime(300)
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenLastCalledWith(
        '/inventory/',
        expect.objectContaining({
          params: { limit: 20, q: 'latte' },
        })
      )
      expect(
        renderer.root.findByType('ul').findAllByType('li').map(getText)
      ).toEqual([
        `${firstProduct.name} × 2$${(firstProduct.price * 2).toFixed(2)}`,
      ])

      // Incoming stock_update must NOT append unrelated off-page products, and removes deleted cart items
      const pickerCountBefore =
        renderer.root.findAllByType(PickerRowType).length
      await act(async () => {
        for (const cb of socketListeners['stock_update'] || []) {
          cb({
            updated: [
              {
                id: 8888,
                name: 'Out-of-Filter Croissant',
                price: 4.0,
                stock: 10,
              },
            ],
            deleted_ids: [firstProduct.id],
          })
        }
        await flushPromises()
      })

      expect(
        renderer.root.findAllByType(PickerRowType).length
      ).toBeLessThanOrEqual(pickerCountBefore)
      expect(
        renderer.root
          .findAllByType(PickerRowType)
          .some((r) => r.props.product.id === 8888)
      ).toBe(false)
      // Deleted item removed from CartSummary
      expect(
        renderer.root.findByType('ul').findAllByType('li').map(getText)
      ).toEqual(['No items added'])
    } finally {
      renderer?.unmount()
    }
  })
})
