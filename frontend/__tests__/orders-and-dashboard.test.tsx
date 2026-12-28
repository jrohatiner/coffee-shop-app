import assert from 'node:assert/strict'
import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import type { DashboardSummary, ProductOut } from '../types/api'

type SocketHandler = (...args: unknown[]) => void

let socketListeners: Record<string, SocketHandler[]> = {}
let pushedRoutes: string[] = []

const fakeRouter = {
  pathname: '/orders',
  push: (url: string) => {
    pushedRoutes.push(url)
    return Promise.resolve(true)
  },
}

const mockUseRouter = jest.fn(() => fakeRouter)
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
  on: (event: string, cb: SocketHandler) => {
    socketListeners[event] = socketListeners[event] || []
    socketListeners[event].push(cb)
  },
  disconnect: () => {},
}))
jest.mock('socket.io-client', () => ({
  io: () => mockIo(),
}))

const formatOrderDateSpy = jest.fn()
jest.mock('../lib/dateFormat', () => {
  const actual =
    jest.requireActual<typeof import('../lib/dateFormat')>('../lib/dateFormat')
  return {
    __esModule: true,
    ...actual,
    formatOrderDate: (createdAt: string) => {
      formatOrderDateSpy(createdAt)
      return actual.formatOrderDate(createdAt)
    },
  }
})

const tableRowRenderSpy = jest.fn()
const tableRowHeaderRenderSpy = jest.fn()
const tableCellRenderSpy = jest.fn()
jest.mock('../components/ui/Table', () => {
  const actual = jest.requireActual<typeof import('../components/ui/Table')>(
    '../components/ui/Table'
  )
  return {
    __esModule: true,
    ...actual,
    TableRow: (props: React.HTMLAttributes<HTMLTableRowElement>) => {
      tableRowRenderSpy(props)
      return actual.TableRow(props)
    },
    TableRowHeader: (
      props: React.ComponentProps<typeof actual.TableRowHeader>
    ) => {
      tableRowHeaderRenderSpy(props)
      return actual.TableRowHeader(props)
    },
    TableCell: (props: React.ComponentProps<typeof actual.TableCell>) => {
      tableCellRenderSpy(props)
      return actual.TableCell(props)
    },
  }
})

import api from '../lib/api'
import { formatOrderDate } from '../lib/dateFormat'
import OrderDetailModal from '../components/OrderDetailModal'
import Orders from '../pages/orders'
import Dashboard from '../pages/dashboard'
import {
  createMemoryStorage,
  createTestJwt,
  flushPromises,
  getText,
} from './test-helpers'

describe('formatOrderDate', () => {
  it('formats valid ISO timestamps identically to Date.prototype.toLocaleString()', () => {
    const timestamps = [
      '2026-11-18T20:30:45Z',
      '2026-01-05T03:07:09.123Z',
      '2026-07-04T00:00:00Z',
    ]
    for (const ts of timestamps) {
      const expected = new Date(ts).toLocaleString()
      assert.equal(formatOrderDate(ts), expected)
    }
  })

  it('returns "Invalid Date" for malformed timestamps without throwing RangeError', () => {
    assert.equal(formatOrderDate('not-a-valid-date'), 'Invalid Date')
    assert.equal(formatOrderDate(''), 'Invalid Date')
    assert.equal(formatOrderDate('2026-99-99T99:99:99Z'), 'Invalid Date')
  })
})

interface TestGlobal {
  IS_REACT_ACT_ENVIRONMENT?: boolean
  localStorage?: ReturnType<typeof createMemoryStorage>
}

const testGlobal = globalThis as unknown as TestGlobal

describe('Orders page', () => {
  const originalApiGet = api.get
  const originalApiPut = api.put
  const originalApiPost = api.post
  const originalToLocaleString = Date.prototype.toLocaleString

  beforeEach(() => {
    testGlobal.IS_REACT_ACT_ENVIRONMENT = true
    socketListeners = {}
    pushedRoutes = []
    const storage = createMemoryStorage()
    storage.setItem('token', createTestJwt({ sub: 'barista@coffee.test' }))
    testGlobal.localStorage = storage
  })

  afterEach(() => {
    api.get = originalApiGet
    api.put = originalApiPut
    api.post = originalApiPost
    Date.prototype.toLocaleString = originalToLocaleString
  })

  it('indexes products by ID, skips missing cart products, preformats valid/invalid dates, and preserves OrderDetailModal payload', async () => {
    const sampleProducts = [
      { id: 10, name: 'Espresso', price: 3.5, stock: 25 },
      { id: 20, name: 'Oat Latte', price: 5.25, stock: 12 },
    ]
    const sampleOrders = [
      {
        id: 101,
        status: 'pending',
        created_at: '2026-11-18T18:15:00Z',
        total_price: 7.0,
        items: [
          {
            id: 1,
            quantity: 2,
            subtotal: 7.0,
            product: { id: 10, name: 'Espresso', price: 3.5 },
          },
        ],
      },
      {
        id: 102,
        status: 'completed',
        created_at: 'malformed-timestamp',
        total_price: 5.25,
        items: [
          {
            id: 2,
            quantity: 1,
            subtotal: 5.25,
            product: { id: 20, name: 'Oat Latte', price: 5.25 },
          },
        ],
      },
    ]

    const expectedValidDate = formatOrderDate(sampleOrders[0].created_at)

    let currentProducts: ProductOut[] = sampleProducts
    api.get = (async (url: string) => {
      if (url === '/orders/') return { data: sampleOrders }
      if (url === '/orders/101') return { data: sampleOrders[0] }
      if (url === '/inventory/') return { data: currentProducts }
      throw new Error(`Unexpected GET ${url}`)
    }) as unknown as typeof api.get

    // Spy on Date.prototype.toLocaleString and formatOrderDate
    let toLocaleStringCalls = 0
    Date.prototype.toLocaleString = function (
      ...args: Parameters<typeof originalToLocaleString>
    ) {
      toLocaleStringCalls++
      return originalToLocaleString.apply(this, args)
    }

    formatOrderDateSpy.mockClear()

    const originalArrayFind = Array.prototype.find
    let productFindCalls = 0
    Array.prototype.find = function (
      this: unknown[],
      ...args: Parameters<typeof originalArrayFind>
    ) {
      if (
        this.length > 0 &&
        this[0] &&
        typeof this[0] === 'object' &&
        'stock' in this[0]
      ) {
        productFindCalls++
      }
      return originalArrayFind.apply(this, args)
    } as typeof Array.prototype.find

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Orders />)
        await flushPromises()
      })

      // Zero calls to Date.prototype.toLocaleString
      assert.equal(toLocaleStringCalls, 0)
      // formatOrderDate ran once per order in sampleOrders (2 orders)
      assert.equal(formatOrderDateSpy.mock.calls.length, 2)

      // Check rendered table rows contain valid formatted date, 'Invalid Date', and formatted totals
      const rows = renderer.root.findAllByType('tr')
      // Header row + 2 order rows
      assert.equal(rows.length, 3)
      const row1Header = getText(rows[1].findByType('th'))
      const row1Cells = rows[1].findAllByType('td').map(getText)
      const row2Header = getText(rows[2].findByType('th'))
      const row2Cells = rows[2].findAllByType('td').map(getText)
      assert.equal(row1Header, '101')
      assert.equal(row1Cells[0], 'Pending')
      assert.equal(row1Cells[1], expectedValidDate)
      assert.equal(row1Cells[2], '$7.00')
      assert.equal(row2Header, '102')
      assert.equal(row2Cells[0], 'Completed')
      assert.equal(row2Cells[1], 'Invalid Date')
      assert.equal(row2Cells[2], '$5.25')

      // Interactive state updates: add both products to cart, verify no checkout status dropdown, open/close modal
      const inputs = renderer.root.findAll(
        (n) => n.type === 'input' && n.props.type === 'number'
      )
      assert.equal(inputs.length, 2)

      await act(async () => {
        inputs[0].props.onChange({ target: { value: '3' } })
        inputs[1].props.onChange({ target: { value: '1' } })
      })

      // Only status filter + page size selects exist (OrderCreator omits status dropdown)
      const selects = renderer.root.findAllByType('select')
      assert.equal(selects.length, 2)

      // Cart items resolved via O(1) Map lookup without products.find and without reformatting dates
      assert.equal(productFindCalls, 0)
      assert.equal(toLocaleStringCalls, 0)
      assert.equal(formatOrderDateSpy.mock.calls.length, 2)

      const cartListItems = renderer.root
        .findByType('ul')
        .findAllByType('li')
        .map(getText)
      assert.deepEqual(cartListItems, [
        'Espresso × 3$10.50',
        'Oat Latte × 1$5.25',
      ])
      assert.match(getText(renderer.root), /Total\$15\.75/)

      // Edge case: missing product in cart (e.g. inventory lacks product 20 while cart still references it)
      currentProducts = [sampleProducts[0]]
      await act(async () => {
        const handlers = socketListeners['stock_update'] || []
        for (const fn of handlers) fn()
        await flushPromises()
      })

      const updatedCartItems = renderer.root
        .findByType('ul')
        .findAllByType('li')
        .map(getText)
      assert.deepEqual(updatedCartItems, ['Espresso × 3$10.50'])

      // Modal payload verification: clicking View passes the exact unmodified Order object
      const buttons = renderer.root.findAllByType('button')
      const viewFirstOrderBtn = buttons.find(
        (b) => getText(b) === 'View order #101'
      )
      assert.ok(viewFirstOrderBtn, 'Expected View button on order row')

      await act(async () => {
        viewFirstOrderBtn.props.onClick()
        await flushPromises()
      })

      const modal = renderer.root.findByType(OrderDetailModal)
      assert.equal(modal.props.order, sampleOrders[0])
      assert.deepEqual(Object.keys(modal.props.order), [
        'id',
        'status',
        'created_at',
        'total_price',
        'items',
      ])
      assert.equal(toLocaleStringCalls, 0)
      assert.equal(formatOrderDateSpy.mock.calls.length, 2)

      // Close modal
      await act(async () => {
        modal.props.onClose()
      })
      assert.equal(renderer.root.findAllByType(OrderDetailModal).length, 0)
    } finally {
      Array.prototype.find = originalArrayFind
      renderer?.unmount()
    }
  })

  it('re-renders only changed rows and avoids redundant formatOrderDate calls on new_order and order_cancelled events', async () => {
    const initialOrders = Array.from({ length: 10 }, (_, i) => ({
      id: 1000 - i,
      status: 'pending',
      created_at: `2026-11-18T18:${String(59 - i).padStart(2, '0')}:00Z`,
    }))

    api.get = (async (url: string) => {
      if (url === '/orders/') return { data: initialOrders }
      if (url === '/inventory/') return { data: [] }
      throw new Error(`Unexpected GET ${url}`)
    }) as unknown as typeof api.get

    formatOrderDateSpy.mockClear()
    tableRowRenderSpy.mockClear()
    tableRowHeaderRenderSpy.mockClear()
    tableCellRenderSpy.mockClear()

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Orders />)
        await flushPromises()
      })

      assert.equal(formatOrderDateSpy.mock.calls.length, 10)
      assert.equal(renderer.root.findAllByType('tr').length, 11) // 1 header + 10 rows

      // Clear spies before emitting a single new_order event
      formatOrderDateSpy.mockClear()
      tableRowRenderSpy.mockClear()
      tableRowHeaderRenderSpy.mockClear()
      tableCellRenderSpy.mockClear()

      const newOrder = {
        id: 1001,
        status: 'pending',
        created_at: '2026-11-18T19:05:00Z',
      }
      await act(async () => {
        for (const fn of socketListeners['new_order'] || []) {
          fn(newOrder)
        }
        await flushPromises()
      })

      assert.equal(renderer.root.findAllByType('tr').length, 12) // 1 header + 11 rows
      // formatOrderDate should run only once for the newly added order
      assert.equal(formatOrderDateSpy.mock.calls.length, 1)
      assert.equal(formatOrderDateSpy.mock.calls[0][0], newOrder.created_at)
      // Only header TableRow + 1 new OrderRow should render (unchanged 10 rows skip)
      assert.equal(tableRowRenderSpy.mock.calls.length, 2)
      assert.equal(tableRowHeaderRenderSpy.mock.calls.length, 1)
      assert.equal(tableCellRenderSpy.mock.calls.length, 4)

      // Clear spies before emitting a single order_cancelled event for an existing order
      formatOrderDateSpy.mockClear()
      tableRowRenderSpy.mockClear()
      tableRowHeaderRenderSpy.mockClear()
      tableCellRenderSpy.mockClear()

      await act(async () => {
        for (const fn of socketListeners['order_cancelled'] || []) {
          fn({ order_id: 1000, status: 'cancelled' })
        }
        await flushPromises()
      })

      // Status cell updated to cancelled without reformatting unchanged created_at
      const rowsAfterCancel = renderer.root.findAllByType('tr')
      const cancelledRow = rowsAfterCancel.find((row) => {
        const headers = row.findAllByType('th')
        return headers.length === 1 && getText(headers[0]) === '1000'
      })
      assert.ok(cancelledRow, 'Expected row for order #1000')
      const cancelledRowCells = cancelledRow.findAllByType('td').map(getText)
      assert.equal(cancelledRowCells[0], 'Cancelled')
      assert.equal(
        cancelledRowCells[1],
        formatOrderDate(initialOrders[0].created_at)
      )
      // Above call to formatOrderDate in assertion adds 1; before that, 0 calls occurred during render
      assert.equal(formatOrderDateSpy.mock.calls.length, 1)
      // Only header TableRow + 1 updated OrderRow should render (unchanged 10 rows skip)
      assert.equal(tableRowRenderSpy.mock.calls.length, 2)
      assert.equal(tableRowHeaderRenderSpy.mock.calls.length, 1)
      assert.equal(tableCellRenderSpy.mock.calls.length, 4)
    } finally {
      renderer?.unmount()
    }
  })

  it('keeps OrderDetailModal open with updated status when starting, completing, or cancelling under an active status filter and never reopens after close', async () => {
    const orderStore = [
      {
        id: 301,
        status: 'pending',
        created_at: '2026-11-18T18:15:00Z',
        total_price: 7.0,
        items: [
          {
            id: 1,
            product_id: 10,
            quantity: 2,
            subtotal: 7.0,
            product: { id: 10, name: 'Espresso', price: 3.5 },
          },
        ],
      },
      {
        id: 302,
        status: 'pending',
        created_at: '2026-11-18T18:20:00Z',
        total_price: 5.25,
        items: [
          {
            id: 2,
            product_id: 20,
            quantity: 1,
            subtotal: 5.25,
            product: { id: 20, name: 'Oat Latte', price: 5.25 },
          },
        ],
      },
    ]

    api.get = (async (
      url: string,
      config?: { params?: { status?: string } }
    ) => {
      if (url === '/orders/') {
        const status = config?.params?.status
        const filtered = status
          ? orderStore.filter((o) => o.status === status)
          : [...orderStore]
        return { data: filtered }
      }
      if (url === '/orders/301') return { data: { ...orderStore[0] } }
      if (url === '/orders/302') return { data: { ...orderStore[1] } }
      if (url === '/inventory/') return { data: [] }
      throw new Error(`Unexpected GET ${url}`)
    }) as unknown as typeof api.get

    api.put = (async (
      url: string,
      _body: unknown,
      config?: { params?: { status?: string } }
    ) => {
      const id = Number(url.replace('/orders/', ''))
      const target = orderStore.find((o) => o.id === id)
      assert.ok(target, `Expected order ${id}`)
      const nextStatus = config?.params?.status
      assert.ok(nextStatus, 'Expected status query param')
      target.status = nextStatus
      return { data: { ...target } }
    }) as unknown as typeof api.put

    api.post = (async (url: string) => {
      const match = /^\/orders\/(\d+)\/cancel$/.exec(url)
      assert.ok(match, `Unexpected POST ${url}`)
      const id = Number(match[1])
      const target = orderStore.find((o) => o.id === id)
      assert.ok(target, `Expected order ${id}`)
      target.status = 'cancelled'
      return { data: { id: target.id, status: 'cancelled' } }
    }) as unknown as typeof api.post

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Orders />)
        await flushPromises()
      })

      const getStatusFilterSelect = () =>
        renderer.root.find(
          (n) => n.type === 'select' && n.props.id === 'orders-status-filter'
        )

      // Activate the "pending" status filter
      await act(async () => {
        getStatusFilterSelect().props.onChange({ target: { value: 'pending' } })
        await flushPromises()
      })

      // Open OrderDetailModal for pending order #301
      const viewOrder301Btn = renderer.root
        .findAllByType('button')
        .find((b) => getText(b) === 'View order #301')
      assert.ok(viewOrder301Btn, 'Expected View button for order #301')

      await act(async () => {
        viewOrder301Btn.props.onClick()
        await flushPromises()
      })

      let modal = renderer.root.findByType(OrderDetailModal)
      assert.equal(modal.props.order.id, 301)
      assert.equal(modal.props.order.status, 'pending')

      // Start order #301 -> leaves filtered "pending" table, but modal stays open as in_progress
      await act(async () => {
        await modal.props.onUpdateStatus(301, 'in_progress')
        await flushPromises()
      })

      assert.equal(
        renderer.root
          .findAllByType('button')
          .some((b) => getText(b) === 'View order #301'),
        false,
        'Expected order #301 row to be removed from pending table'
      )
      modal = renderer.root.findByType(OrderDetailModal)
      assert.equal(modal.props.order.id, 301)
      assert.equal(modal.props.order.status, 'in_progress')

      // Complete order #301 from the still-open modal -> modal stays open as completed
      await act(async () => {
        await modal.props.onUpdateStatus(301, 'completed')
        await flushPromises()
      })

      modal = renderer.root.findByType(OrderDetailModal)
      assert.equal(modal.props.order.id, 301)
      assert.equal(modal.props.order.status, 'completed')

      // Close modal -> clears selection state cleanly
      await act(async () => {
        modal.props.onClose()
      })
      assert.equal(renderer.root.findAllByType(OrderDetailModal).length, 0)

      // Switch filter to "completed" (where #301 is visible again) -> closed modal must NOT reopen
      await act(async () => {
        getStatusFilterSelect().props.onChange({
          target: { value: 'completed' },
        })
        await flushPromises()
      })
      assert.equal(
        renderer.root
          .findAllByType('button')
          .some((b) => getText(b) === 'View order #301'),
        true,
        'Expected order #301 to appear under completed filter'
      )
      assert.equal(renderer.root.findAllByType(OrderDetailModal).length, 0)

      // Switch back to "pending" filter, open #302, and cancel it from the modal
      await act(async () => {
        getStatusFilterSelect().props.onChange({ target: { value: 'pending' } })
        await flushPromises()
      })

      const viewOrder302Btn = renderer.root
        .findAllByType('button')
        .find((b) => getText(b) === 'View order #302')
      assert.ok(viewOrder302Btn, 'Expected View button for order #302')

      await act(async () => {
        viewOrder302Btn.props.onClick()
        await flushPromises()
      })

      modal = renderer.root.findByType(OrderDetailModal)
      assert.equal(modal.props.order.id, 302)

      await act(async () => {
        await modal.props.onCancel(302)
        await flushPromises()
      })

      assert.equal(
        renderer.root
          .findAllByType('button')
          .some((b) => getText(b) === 'View order #302'),
        false,
        'Expected order #302 row to be removed from pending table after cancel'
      )
      modal = renderer.root.findByType(OrderDetailModal)
      assert.equal(modal.props.order.id, 302)
      assert.equal(modal.props.order.status, 'cancelled')

      // Close modal and clear filter -> modal must NOT reopen
      await act(async () => {
        modal.props.onClose()
      })
      assert.equal(renderer.root.findAllByType(OrderDetailModal).length, 0)

      await act(async () => {
        getStatusFilterSelect().props.onChange({ target: { value: '' } })
        await flushPromises()
      })
      assert.equal(renderer.root.findAllByType(OrderDetailModal).length, 0)
    } finally {
      renderer?.unmount()
    }
  })

  it('syncs selectedOrderSnapshot on remote Socket.IO order_updated and order_cancelled events for a filtered modal order', async () => {
    const orderStore = [
      {
        id: 401,
        status: 'pending',
        created_at: '2026-11-18T19:00:00Z',
        total_price: 8.5,
        items: [],
      },
    ]

    api.get = (async (
      url: string,
      config?: { params?: { status?: string } }
    ) => {
      if (url === '/orders/') {
        const status = config?.params?.status
        const filtered = status
          ? orderStore.filter((o) => o.status === status)
          : [...orderStore]
        return { data: filtered }
      }
      if (url === '/orders/401') return { data: { ...orderStore[0] } }
      if (url === '/inventory/') return { data: [] }
      throw new Error(`Unexpected GET ${url}`)
    }) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Orders />)
        await flushPromises()
      })

      const getStatusFilterSelect = () =>
        renderer.root.find(
          (n) => n.type === 'select' && n.props.id === 'orders-status-filter'
        )

      // Filter by pending and open order #401
      await act(async () => {
        getStatusFilterSelect().props.onChange({ target: { value: 'pending' } })
        await flushPromises()
      })

      const viewOrder401Btn = renderer.root
        .findAllByType('button')
        .find((b) => getText(b) === 'View order #401')
      assert.ok(viewOrder401Btn, 'Expected View button for order #401')

      await act(async () => {
        viewOrder401Btn.props.onClick()
        await flushPromises()
      })

      // Remote order_updated moves #401 to in_progress -> removed from pending table, modal stays open and updates
      orderStore[0].status = 'in_progress'
      await act(async () => {
        for (const fn of socketListeners['order_updated'] || []) {
          fn({ id: 401, status: 'in_progress' })
        }
        await flushPromises()
      })

      assert.equal(
        renderer.root
          .findAllByType('button')
          .some((b) => getText(b) === 'View order #401'),
        false
      )
      let modal = renderer.root.findByType(OrderDetailModal)
      assert.equal(modal.props.order.id, 401)
      assert.equal(modal.props.order.status, 'in_progress')

      // Second remote order_updated while #401 is already filtered out -> snapshot still syncs
      orderStore[0].status = 'completed'
      await act(async () => {
        for (const fn of socketListeners['order_updated'] || []) {
          fn({ order_id: 401, status: 'completed' })
        }
        await flushPromises()
      })

      modal = renderer.root.findByType(OrderDetailModal)
      assert.equal(modal.props.order.status, 'completed')

      // Remote order_cancelled while #401 is filtered out -> snapshot updates to cancelled
      orderStore[0].status = 'cancelled'
      await act(async () => {
        for (const fn of socketListeners['order_cancelled'] || []) {
          fn({ order_id: 401 })
        }
        await flushPromises()
      })

      modal = renderer.root.findByType(OrderDetailModal)
      assert.equal(modal.props.order.status, 'cancelled')

      // Close modal and switch to All statuses -> closed modal does not reopen
      await act(async () => {
        modal.props.onClose()
      })
      assert.equal(renderer.root.findAllByType(OrderDetailModal).length, 0)

      await act(async () => {
        getStatusFilterSelect().props.onChange({ target: { value: '' } })
        await flushPromises()
      })
      assert.equal(renderer.root.findAllByType(OrderDetailModal).length, 0)
    } finally {
      renderer?.unmount()
    }
  })
})

describe('Dashboard page', () => {
  const originalApiGet = api.get
  const originalApiPut = api.put
  const originalApiPost = api.post
  const originalToLocaleString = Date.prototype.toLocaleString

  beforeEach(() => {
    testGlobal.IS_REACT_ACT_ENVIRONMENT = true
    socketListeners = {}
    pushedRoutes = []
    const storage = createMemoryStorage()
    storage.setItem(
      'token',
      createTestJwt({ sub: 'manager@coffee.test', is_manager: true })
    )
    testGlobal.localStorage = storage
  })

  afterEach(() => {
    api.get = originalApiGet
    api.put = originalApiPut
    api.post = originalApiPost
    Date.prototype.toLocaleString = originalToLocaleString
    jest.useRealTimers()
  })

  it('preformats valid and invalid recentOrders dates and renders formatted totals in Table without calling toLocaleString()', async () => {
    const recentOrders = [
      {
        id: 201,
        status: 'completed',
        created_at: '2026-11-18T12:00:00Z',
        total_price: 12.5,
      },
      {
        id: 202,
        status: 'pending',
        created_at: 'bad-date',
        total_price: 6,
      },
    ]
    const expectedDate = formatOrderDate(recentOrders[0].created_at)

    api.get = (async (url: string) => {
      assert.equal(url, '/dashboard/summary')
      return {
        data: { totalSales: 48.5, recentOrders } satisfies DashboardSummary,
      }
    }) as unknown as typeof api.get

    let toLocaleStringCalls = 0
    Date.prototype.toLocaleString = function (
      ...args: Parameters<typeof originalToLocaleString>
    ) {
      toLocaleStringCalls++
      return originalToLocaleString.apply(this, args)
    }

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Dashboard />)
        await flushPromises()
      })

      assert.equal(toLocaleStringCalls, 0)
      assert.match(getText(renderer.root), /\$48\.50/)

      const rows = renderer.root.findAllByType('tr')
      assert.equal(rows.length, 3) // 1 header + 2 order rows
      assert.equal(getText(rows[1].findByType('th')), '#201')
      const row1Cells = rows[1].findAllByType('td').map(getText)
      assert.equal(row1Cells[0], 'Completed')
      assert.equal(row1Cells[1], expectedDate)
      assert.equal(row1Cells[2], '$12.50')
      assert.equal(row1Cells[3], 'View order #201')

      assert.equal(getText(rows[2].findByType('th')), '#202')
      const row2Cells = rows[2].findAllByType('td').map(getText)
      assert.equal(row2Cells[0], 'Pending')
      assert.equal(row2Cells[1], 'Invalid Date')
      assert.equal(row2Cells[2], '$6.00')
      assert.equal(row2Cells[3], 'View order #202')

      // View all orders link points to /orders
      const links = renderer.root.findAllByType('a')
      const viewAllLink = links.find((a) => getText(a) === 'View all orders')
      assert.ok(viewAllLink, 'Expected View all orders link')
      assert.equal(viewAllLink.props.href, '/orders')

      // Ensure original API objects were not mutated
      assert.deepEqual(Object.keys(recentOrders[0]), [
        'id',
        'status',
        'created_at',
        'total_price',
      ])
    } finally {
      renderer?.unmount()
    }
  })

  it('renders an accessible empty state with link to /orders when recentOrders is empty or missing', async () => {
    api.get = (async () => ({
      data: { totalSales: 15 } satisfies DashboardSummary,
    })) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Dashboard />)
        await flushPromises()
      })

      const statusNodes = renderer.root.findAll(
        (n) => typeof n.type === 'string' && n.props.role === 'status'
      )
      const emptyStatus = statusNodes.find((n) =>
        getText(n).includes('No recent orders yet.')
      )
      assert.ok(emptyStatus, 'Expected polite status region for empty orders')
      assert.equal(emptyStatus.props['aria-live'], 'polite')
      const emptyLinks = emptyStatus.findAllByType('a')
      assert.ok(
        emptyLinks.some((a) => a.props.href === '/orders'),
        'Expected link to /orders inside empty state status region'
      )
    } finally {
      renderer?.unmount()
    }
  })

  it('opens OrderDetailModal on View, reconciles status update/cancel in place with zero summary refetches, preserves data on Refresh error, and debounces malformed Socket.IO bursts', async () => {
    jest.useFakeTimers()
    let summaryCalls = 0
    let failNextSummary = false
    let currentStatus = 'pending'

    api.get = (async (url: string) => {
      if (url === '/dashboard/summary') {
        summaryCalls += 1
        if (failNextSummary) {
          failNextSummary = false
          throw { response: { data: { detail: 'Transient backend timeout' } } }
        }
        return {
          data: {
            totalSales: currentStatus === 'cancelled' ? 0 : 14.75,
            recentOrders: [
              {
                id: 1048,
                status: currentStatus,
                created_at: '2026-12-10T14:14:00Z',
                total_price: 14.75,
              },
            ],
          } satisfies DashboardSummary,
        }
      }
      if (url === '/orders/1048') {
        return {
          data: {
            id: 1048,
            status: currentStatus,
            created_at: '2026-12-10T14:14:00Z',
            total_price: 14.75,
            items: [
              {
                id: 1,
                product_id: 10,
                quantity: 2,
                subtotal: 11.0,
                product: { id: 10, name: 'Oat Milk Latte', price: 5.5 },
              },
              {
                id: 2,
                product_id: 11,
                quantity: 1,
                subtotal: 3.75,
                product: { id: 11, name: 'Butter Croissant', price: 3.75 },
              },
            ],
          },
        }
      }
      throw new Error(`Unexpected GET ${url}`)
    }) as unknown as typeof api.get

    api.put = (async (
      url: string,
      body: unknown,
      config?: { params?: { status?: string } }
    ) => {
      assert.equal(url, '/orders/1048')
      assert.equal(body, null)
      const nextStatus = config?.params?.status
      assert.ok(nextStatus, 'Expected status query param')
      currentStatus = nextStatus
      return {
        data: {
          id: 1048,
          status: currentStatus,
          created_at: '2026-12-10T14:14:00Z',
          total_price: 14.75,
          items: [],
        },
      }
    }) as unknown as typeof api.put

    api.post = (async (url: string) => {
      assert.equal(url, '/orders/1048/cancel')
      currentStatus = 'cancelled'
      return { data: { id: 1048, status: 'cancelled' } }
    }) as unknown as typeof api.post

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Dashboard />)
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)

      // Click View -> opens OrderDetailModal
      const viewBtn = renderer.root
        .findAllByType('button')
        .find((b) => getText(b) === 'View order #1048')
      assert.ok(viewBtn)

      await act(async () => {
        viewBtn.props.onClick()
        await flushPromises()
      })

      const modal = renderer.root.findByType(OrderDetailModal)
      assert.equal(modal.props.order.id, 1048)

      // Update status via modal -> reconciles in place with zero summary refetches
      await act(async () => {
        await modal.props.onUpdateStatus(1048, 'in_progress')
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)
      assert.match(getText(renderer.root), /In Progress/)

      // Local socket echo for update is suppressed with zero summary refetches
      await act(async () => {
        for (const fn of socketListeners['order_updated'] || []) {
          fn({
            id: 1048,
            status: 'in_progress',
            created_at: '2026-12-10T14:14:00Z',
            total_price: 14.75,
          })
        }
        jest.advanceTimersByTime(300)
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)

      // Complete status via modal -> sends status=completed as query param and reconciles in place
      await act(async () => {
        await modal.props.onUpdateStatus(1048, 'completed')
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)
      assert.match(getText(renderer.root), /Completed/)

      // Cancel via modal -> reconciles status and totalSales in place with zero summary refetches
      await act(async () => {
        await modal.props.onCancel(1048)
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)
      assert.match(getText(renderer.root), /Cancelled/)
      assert.match(getText(renderer.root), /\$0\.00/)

      // Local socket echo for cancel is suppressed (no refetch, no double subtract)
      await act(async () => {
        for (const fn of socketListeners['order_cancelled'] || []) {
          fn({
            id: 1048,
            status: 'cancelled',
            created_at: '2026-12-10T14:14:00Z',
            total_price: 14.75,
          })
        }
        jest.advanceTimersByTime(300)
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)
      assert.match(getText(renderer.root), /\$0\.00/)

      // Close modal
      await act(async () => {
        modal.props.onClose()
      })
      assert.equal(renderer.root.findAllByType(OrderDetailModal).length, 0)

      // Clicking Refresh on transient error keeps visible summary data intact
      failNextSummary = true
      const refreshBtn = renderer.root
        .findAllByType('button')
        .find((b) => getText(b).trim() === 'Refresh')
      assert.ok(refreshBtn)

      await act(async () => {
        refreshBtn.props.onClick()
        await flushPromises()
      })
      assert.equal(summaryCalls, 2)
      assert.match(getText(renderer.root), /Transient backend timeout/)
      assert.match(getText(renderer.root), /#1048/)

      // Rapid malformed/partial Socket.IO event burst (missing total_price) coalesces into a single fallback reload
      await act(async () => {
        for (const fn of socketListeners['new_order'] || []) fn({ id: 1049 })
        for (const fn of socketListeners['order_updated'] || [])
          fn({ id: 1049 })
        for (const fn of socketListeners['order_cancelled'] || [])
          fn({ id: 1049, status: 'cancelled' })
      })
      assert.equal(summaryCalls, 2)

      await act(async () => {
        jest.advanceTimersByTime(300)
        await flushPromises()
      })
      assert.equal(summaryCalls, 3)
    } finally {
      renderer?.unmount()
    }
  })

  it('reconciles valid Socket.IO new_order, order_updated, and order_cancelled payloads in place with zero refetches, 10-row cap, and duplicate deduplication', async () => {
    jest.useFakeTimers()
    let summaryCalls = 0
    const initialRecentOrders = Array.from({ length: 10 }, (_, idx) => ({
      id: 2000 - idx,
      status: 'pending',
      created_at: `2026-12-10T10:${String(59 - idx).padStart(2, '0')}:00Z`,
      total_price: 5.0,
    }))

    api.get = (async (url: string) => {
      assert.equal(url, '/dashboard/summary')
      summaryCalls += 1
      return {
        data: {
          totalSales: 50.0,
          recentOrders: initialRecentOrders,
        } satisfies DashboardSummary,
      }
    }) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Dashboard />)
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)
      assert.match(getText(renderer.root), /\$50\.00/)

      // Capture Refresh button onClick identity before summary updates
      const initialRefreshOnClick = renderer.root
        .findAllByType('button')
        .find((b) => getText(b).trim() === 'Refresh')?.props.onClick
      assert.ok(initialRefreshOnClick)

      // 1. Valid new_order inserts at top, caps recentOrders at 10, and increments totalSales
      const order2001 = {
        id: 2001,
        status: 'pending',
        created_at: '2026-12-10T11:05:00Z',
        total_price: 12.35,
      }
      await act(async () => {
        for (const fn of socketListeners['new_order'] || []) fn(order2001)
        jest.advanceTimersByTime(300)
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)
      assert.match(getText(renderer.root), /\$62\.35/)

      const rowsAfterCreate = renderer.root.findAllByType('tr')
      assert.equal(rowsAfterCreate.length, 11) // 1 header + 10 rows
      assert.equal(getText(rowsAfterCreate[1].findByType('th')), '#2001')

      // Refresh callback remains stable across summary updates
      const updatedRefreshOnClick = renderer.root
        .findAllByType('button')
        .find((b) => getText(b).trim() === 'Refresh')?.props.onClick
      assert.equal(updatedRefreshOnClick, initialRefreshOnClick)

      // 2. Duplicate new_order (both already in recentOrders and already in initial load) never double-counts totalSales
      await act(async () => {
        for (const fn of socketListeners['new_order'] || []) {
          fn(order2001)
          fn(initialRecentOrders[0])
        }
        jest.advanceTimersByTime(300)
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)
      assert.match(getText(renderer.root), /\$62\.35/)

      // 3. Cancelled new_order does not add total_price to totalSales
      await act(async () => {
        for (const fn of socketListeners['new_order'] || []) {
          fn({
            id: 2002,
            status: 'cancelled',
            created_at: '2026-12-10T11:06:00Z',
            total_price: 9.99,
          })
        }
        jest.advanceTimersByTime(300)
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)
      assert.match(getText(renderer.root), /\$62\.35/)

      // 4. Valid order_updated updates row status in place and leaves totalSales unchanged
      await act(async () => {
        for (const fn of socketListeners['order_updated'] || []) {
          fn({
            id: 2001,
            status: 'completed',
            created_at: '2026-12-10T11:05:00Z',
            total_price: 12.35,
          })
        }
        jest.advanceTimersByTime(300)
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)
      assert.match(getText(renderer.root), /\$62\.35/)
      const updatedRow = renderer.root
        .findAllByType('tr')
        .find((r) =>
          r.findAllByType('th').some((th) => getText(th) === '#2001')
        )
      assert.ok(updatedRow)
      assert.equal(getText(updatedRow.findAllByType('td')[0]), 'Completed')

      // 5. Valid order_cancelled subtracts total_price (rounded to 2 decimals) and deduplicates repeats
      await act(async () => {
        for (const fn of socketListeners['order_cancelled'] || []) {
          fn({
            id: 2001,
            status: 'cancelled',
            created_at: '2026-12-10T11:05:00Z',
            total_price: 12.35,
          })
          fn({
            id: 2001,
            status: 'cancelled',
            created_at: '2026-12-10T11:05:00Z',
            total_price: 12.35,
          })
        }
        jest.advanceTimersByTime(300)
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)
      assert.match(getText(renderer.root), /\$50\.00/)

      // 6. Push 10 newer orders so #2001 is evicted from recentOrders; duplicate events for #2001 still deduplicate via bounded cache
      await act(async () => {
        for (let i = 1; i <= 10; i++) {
          for (const fn of socketListeners['new_order'] || []) {
            fn({
              id: 2010 + i,
              status: 'pending',
              created_at: `2026-12-10T12:${String(i).padStart(2, '0')}:00Z`,
              total_price: 1.0,
            })
          }
        }
        // Evicted order #2001 duplicate create and cancel must not change totalSales ($60.00)
        for (const fn of socketListeners['new_order'] || []) fn(order2001)
        for (const fn of socketListeners['order_cancelled'] || []) {
          fn({
            id: 2001,
            status: 'cancelled',
            created_at: '2026-12-10T11:05:00Z',
            total_price: 12.35,
          })
        }
        jest.advanceTimersByTime(300)
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)
      assert.match(getText(renderer.root), /\$60\.00/)

      // 7. Cancelling an order whose total_price exceeds totalSales clamps totalSales to $0.00
      await act(async () => {
        for (const fn of socketListeners['order_cancelled'] || []) {
          fn({
            id: 2020,
            status: 'cancelled',
            created_at: '2026-12-10T12:10:00Z',
            total_price: 999.99,
          })
        }
        jest.advanceTimersByTime(300)
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)
      assert.match(getText(renderer.root), /\$0\.00/)
    } finally {
      renderer?.unmount()
    }
  })

  it('aborts superseded summary requests on overlapping Refresh and on unmount without showing error banners for canceled requests', async () => {
    const signals: Array<AbortSignal | undefined> = []
    const resolvers: Array<{
      resolve: (value: { data: DashboardSummary }) => void
      reject: (reason: unknown) => void
    }> = []

    api.get = ((url: string, config?: { signal?: AbortSignal }) => {
      assert.equal(url, '/dashboard/summary')
      signals.push(config?.signal)
      return new Promise<{ data: DashboardSummary }>((resolve, reject) => {
        resolvers.push({ resolve, reject })
      })
    }) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Dashboard />)
        await flushPromises()
      })

      assert.equal(signals.length, 1)
      assert.ok(signals[0], 'Expected AbortSignal on initial summary request')
      assert.equal(signals[0]?.aborted, false)

      // Trigger overlapping Refresh while initial request is still pending
      const refreshBtn = renderer.root
        .findAllByType('button')
        .find((b) => getText(b).trim() === 'Refresh')
      assert.ok(refreshBtn)

      await act(async () => {
        refreshBtn.props.onClick()
        await flushPromises()
      })

      assert.equal(signals.length, 2)
      assert.equal(
        signals[0]?.aborted,
        true,
        'Expected superseded request AbortSignal to be aborted'
      )
      assert.equal(signals[1]?.aborted, false)

      // Reject first request with Axios CanceledError -> must not render error banner
      await act(async () => {
        const canceledErr = new Error('canceled') as Error & { code?: string }
        canceledErr.name = 'CanceledError'
        canceledErr.code = 'ERR_CANCELED'
        resolvers[0].reject(canceledErr)
        await flushPromises()
      })
      assert.equal(
        renderer.root.findAll(
          (n) => typeof n.type === 'string' && n.props.role === 'alert'
        ).length,
        0
      )

      // Resolve second request
      await act(async () => {
        resolvers[1].resolve({
          data: { totalSales: 25.5, recentOrders: [] },
        })
        await flushPromises()
      })
      assert.match(getText(renderer.root), /\$25\.50/)

      // Trigger a third request and unmount while in flight -> AbortSignal must abort
      await act(async () => {
        refreshBtn.props.onClick()
        await flushPromises()
      })
      assert.equal(signals.length, 3)
      assert.equal(signals[2]?.aborted, false)

      await act(async () => {
        renderer.unmount()
      })
      assert.equal(
        signals[2]?.aborted,
        true,
        'Expected in-flight summary request to abort on unmount'
      )
    } finally {
      try {
        renderer?.unmount()
      } catch {
        // Already unmounted
      }
    }
  })

  it('respects shouldTrackLocalEcho when socket is connected with an id and falls back only when required total_price is missing', async () => {
    jest.useFakeTimers()
    let summaryCalls = 0
    mockIo.mockImplementationOnce(() => ({
      id: 'sock-connected-42',
      connected: true,
      on: (event: string, cb: SocketHandler) => {
        socketListeners[event] = socketListeners[event] || []
        socketListeners[event].push(cb)
      },
      disconnect: () => {},
    }))

    api.get = (async (url: string) => {
      if (url === '/dashboard/summary') {
        summaryCalls += 1
        return {
          data: {
            totalSales: 30.0,
            recentOrders: [
              {
                id: 3001,
                status: 'pending',
                created_at: '2026-12-10T15:00:00Z',
                total_price: 10.0,
              },
            ],
          } satisfies DashboardSummary,
        }
      }
      if (url === '/orders/3001') {
        return {
          data: {
            id: 3001,
            status: 'pending',
            created_at: '2026-12-10T15:00:00Z',
            total_price: 10.0,
            items: [],
          },
        }
      }
      throw new Error(`Unexpected GET ${url}`)
    }) as unknown as typeof api.get

    api.put = (async (
      url: string,
      body: unknown,
      config?: { params?: { status?: string } }
    ) => {
      assert.equal(url, '/orders/3001')
      assert.equal(body, null)
      assert.equal(config?.params?.status, 'in_progress')
      return {
        data: {
          id: 3001,
          status: config?.params?.status,
          created_at: '2026-12-10T15:00:00Z',
          total_price: 10.0,
          items: [],
        },
      }
    }) as unknown as typeof api.put

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Dashboard />)
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)

      // Open modal and update status while socket is connected with id -> backend skip_sid handles echo,
      // so client does NOT arm local echo suppression and remote order_updated for #3001 is still applied
      const viewBtn = renderer.root
        .findAllByType('button')
        .find((b) => getText(b) === 'View order #3001')
      assert.ok(viewBtn)
      await act(async () => {
        viewBtn.props.onClick()
        await flushPromises()
      })
      const modal = renderer.root.findByType(OrderDetailModal)
      await act(async () => {
        await modal.props.onUpdateStatus(3001, 'in_progress')
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)

      // Subsequent remote order_updated (without total_price) still reconciles in place with zero refetches
      await act(async () => {
        for (const fn of socketListeners['order_updated'] || []) {
          fn({ id: 3001, status: 'completed' })
        }
        jest.advanceTimersByTime(300)
        await flushPromises()
      })
      assert.equal(summaryCalls, 1)
      assert.match(getText(renderer.root), /Completed/)
      assert.match(getText(renderer.root), /\$30\.00/)

      // Partial order_cancelled omitting required total_price triggers a single debounced fallback reload
      await act(async () => {
        for (const fn of socketListeners['order_cancelled'] || []) {
          fn({ id: 3001, status: 'cancelled' })
        }
        jest.advanceTimersByTime(300)
        await flushPromises()
      })
      assert.equal(summaryCalls, 2)
    } finally {
      renderer?.unmount()
    }
  })
})
