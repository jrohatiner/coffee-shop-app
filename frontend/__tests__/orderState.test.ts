import {
  extractFiniteTotalPrice,
  extractOrderId,
  extractOrderStockDelta,
  formatCurrency,
  formatOrderStatus,
  hasDeleteDetail,
  ORDER_STATUS_OPTIONS,
  OrderSummary,
  parseStockDelta,
  ProductItem,
  reconcileCancelledOrder,
  reconcileCreatedOrder,
  reconcileProductsDelta,
  reconcileUpdatedOrder,
  toOrderSummary,
  toProductItem,
} from '@/lib/orderState'

describe('orderState reconciliation', () => {
  it('strips nested items and user_id from full OrderOut response', () => {
    const fullOrder = {
      id: 10,
      user_id: 1,
      status: 'pending',
      created_at: '2026-11-18T12:00:00',
      items: [
        {
          id: 1,
          product_id: 2,
          quantity: 3,
          product: { id: 2, name: 'Latte', price: 4.5, stock: 77 },
        },
      ],
    }
    const summary = toOrderSummary(fullOrder)
    expect(summary).toEqual({
      id: 10,
      status: 'pending',
      created_at: '2026-11-18T12:00:00',
    })
  })

  it('deduplicates local POST /orders response and concurrent new_order socket event', () => {
    const initial: OrderSummary[] = [
      { id: 1, status: 'pending', created_at: '2026-11-18T10:00:00' },
    ]
    const postResponse = {
      id: 2,
      user_id: 1,
      status: 'pending',
      created_at: '2026-11-18T10:05:00',
      items: [{ id: 5, quantity: 1 }],
    }
    const socketPayload = {
      id: 2,
      status: 'pending',
      created_at: '2026-11-18T10:05:00',
    }

    // Case A: HTTP resolves first, then socket arrives (newest-first order)
    const afterHttp = reconcileCreatedOrder(initial, postResponse)
    const afterSocket = reconcileCreatedOrder(afterHttp, socketPayload)
    expect(afterSocket).toHaveLength(2)
    expect(afterSocket.map((o) => o.id)).toEqual([2, 1])

    // Case B: Socket arrives first, then HTTP resolves (newest-first order)
    const socketFirst = reconcileCreatedOrder(initial, socketPayload)
    const httpSecond = reconcileCreatedOrder(socketFirst, postResponse)
    expect(httpSecond).toHaveLength(2)
    expect(httpSecond.map((o) => o.id)).toEqual([2, 1])
  })

  it('deduplicates local cancelOrder response and concurrent order_cancelled socket events', () => {
    const initial: OrderSummary[] = [
      { id: 2, status: 'pending', created_at: '2026-11-18T10:05:00' },
      { id: 1, status: 'pending', created_at: '2026-11-18T10:00:00' },
    ]
    const cancelHttp = {
      id: 2,
      user_id: 1,
      status: 'cancelled',
      created_at: '2026-11-18T10:05:00',
      items: [],
    }
    const cancelSocket = {
      id: 2,
      order_id: 2,
      status: 'cancelled',
      created_at: '2026-11-18T10:05:00',
    }

    const step1 = reconcileCancelledOrder(initial, cancelHttp)
    const step2 = reconcileCancelledOrder(step1, cancelSocket)
    expect(step2).toHaveLength(2)
    expect(step2[0].status).toBe('cancelled')
  })

  it('preserves cancelled status when out-of-order order_cancelled arrives before delayed new_order', () => {
    const initial: OrderSummary[] = []
    const cancelFirst = reconcileCancelledOrder(initial, {
      id: 7,
      order_id: 7,
      status: 'cancelled',
      created_at: '2026-11-18T11:00:00',
    })
    const delayedNewOrder = reconcileCreatedOrder(cancelFirst, {
      id: 7,
      status: 'pending',
      created_at: '2026-11-18T11:00:00',
    })
    expect(delayedNewOrder).toHaveLength(1)
    expect(delayedNewOrder[0].id).toBe(7)
    expect(delayedNewOrder[0].status).toBe('cancelled')
  })

  it('updates existing row for legacy { order_id } cancel payload', () => {
    const initial: OrderSummary[] = [
      { id: 5, status: 'pending', created_at: '2026-11-18T09:00:00' },
    ]
    const updated = reconcileCancelledOrder(initial, { order_id: 5 })
    expect(updated).toHaveLength(1)
    expect(updated[0].status).toBe('cancelled')
  })

  it('bounds page size, ignores non-page-1 inserts and older unseen cancellations, and honors statusFilter', () => {
    const page1: OrderSummary[] = [
      { id: 20, status: 'pending', created_at: '2026-11-18T10:20:00' },
      { id: 19, status: 'pending', created_at: '2026-11-18T10:19:00' },
    ]
    const withNew = reconcileCreatedOrder(
      page1,
      { id: 21, status: 'pending', created_at: '2026-11-18T10:21:00' },
      { page: 1, pageSize: 2, hasMore: true }
    )
    expect(withNew.map((o) => o.id)).toEqual([21, 20])

    const onPage2 = reconcileCreatedOrder(
      page1,
      { id: 22, status: 'pending', created_at: '2026-11-18T10:22:00' },
      { page: 2, pageSize: 2, hasMore: true }
    )
    expect(onPage2).toBe(page1)

    const olderCancel = reconcileCancelledOrder(
      page1,
      {
        id: 5,
        order_id: 5,
        status: 'cancelled',
        created_at: '2026-11-18T08:05:00',
      },
      { page: 1, pageSize: 2, hasMore: true }
    )
    expect(olderCancel).toBe(page1)

    // Removes existing order when active statusFilter excludes cancelled status
    const filteredAfterCancel = reconcileCancelledOrder(
      page1,
      { id: 20, status: 'cancelled' },
      { page: 1, pageSize: 2, statusFilter: 'pending' }
    )
    expect(filteredAfterCancel.map((o) => o.id)).toEqual([19])

    // Keeps existing cancelled order when statusFilter is 'cancelled'
    const cancelledFilterMatch = reconcileCancelledOrder(
      page1,
      { id: 20, status: 'cancelled' },
      { page: 1, pageSize: 2, statusFilter: 'cancelled' }
    )
    expect(
      cancelledFilterMatch.map((o) => ({ id: o.id, status: o.status }))
    ).toEqual([
      { id: 20, status: 'cancelled' },
      { id: 19, status: 'pending' },
    ])
  })

  it('merges product deltas while preserving unchanged object references, appending new products, and deleting removed IDs', () => {
    const p1: ProductItem = { id: 1, name: 'Espresso', price: 3.0, stock: 10 }
    const p2: ProductItem = { id: 2, name: 'Latte', price: 4.5, stock: 20 }
    const p3: ProductItem = { id: 3, name: 'Cold Brew', price: 5.0, stock: 8 }
    const initial = [p1, p2, p3]

    const next = reconcileProductsDelta(initial, {
      updated: [
        { id: 1, name: 'Espresso', price: 3.0, stock: 6 },
        { id: 4, name: 'Flat White', price: 4.75, stock: 15 },
      ],
      deleted_ids: [3],
    })

    expect(next).toHaveLength(3)
    expect(next[0]).toEqual({ id: 1, name: 'Espresso', price: 3.0, stock: 6 })
    expect(next[0]).not.toBe(p1)
    // Unchanged product keeps exact object identity so React.memo rows skip re-renders
    expect(next[1]).toBe(p2)
    expect(next[2]).toEqual({
      id: 4,
      name: 'Flat White',
      price: 4.75,
      stock: 15,
    })

    // Applying the same delta again is a strict reference no-op
    const idempotent = reconcileProductsDelta(next, {
      updated: [{ id: 1, name: 'Espresso', price: 3.0, stock: 6 }],
      deleted_ids: [999],
    })
    expect(idempotent).toBe(next)
  })

  it('updates loaded slice in place and ignores unseen products when appendUnseen is false', () => {
    const p1: ProductItem = { id: 1, name: 'Espresso', price: 3.0, stock: 10 }
    const p2: ProductItem = { id: 2, name: 'Latte', price: 4.5, stock: 20 }
    const slice = [p1, p2]

    const updated = reconcileProductsDelta(
      slice,
      {
        updated: [
          { id: 1, name: 'Espresso', price: 3.0, stock: 8 },
          { id: 99, name: 'Off-Page Tea', price: 3.5, stock: 40 },
        ],
        deleted_ids: [2, 100],
      },
      { appendUnseen: false }
    )

    expect(updated).toEqual([{ id: 1, name: 'Espresso', price: 3.0, stock: 8 }])

    // Unseen-only delta returns exact same array reference
    const noOp = reconcileProductsDelta(
      updated,
      {
        updated: [{ id: 99, name: 'Off-Page Tea', price: 3.5, stock: 39 }],
        deleted_ids: [100],
      },
      { appendUnseen: false }
    )
    expect(noOp).toBe(updated)
  })

  it('distinguishes authoritative payloads from legacy/mocked payloads via validation helpers', () => {
    expect(
      toProductItem({ id: 1, name: 'Mocha', price: 4.8, stock: 12 })
    ).toEqual({
      id: 1,
      name: 'Mocha',
      price: 4.8,
      stock: 12,
    })
    expect(toProductItem({ id: 1 })).toBeNull()
    expect(toProductItem(null)).toBeNull()

    expect(hasDeleteDetail({ detail: 'Product deleted' })).toBe(true)
    expect(hasDeleteDetail({})).toBe(false)

    expect(parseStockDelta(undefined)).toBeNull()
    expect(parseStockDelta({})).toBeNull()
    expect(
      parseStockDelta({ updated: [{ id: 1 }], deleted_ids: [] })
    ).toBeNull()
    expect(
      parseStockDelta({
        updated: [{ id: 2, name: 'Latte', price: 4.5, stock: 19 }],
        deleted_ids: [9],
      })
    ).toEqual({
      updated: [{ id: 2, name: 'Latte', price: 4.5, stock: 19 }],
      deleted_ids: [9],
    })

    // Deduplicates split items and ignores null product on partial cancel restock
    const orderDelta = extractOrderStockDelta({
      id: 42,
      status: 'cancelled',
      items: [
        {
          id: 1,
          product_id: 2,
          quantity: 1,
          product: { id: 2, name: 'Latte', price: 4.5, stock: 25 },
        },
        {
          id: 2,
          product_id: 2,
          quantity: 2,
          product: { id: 2, name: 'Latte', price: 4.5, stock: 25 },
        },
        { id: 3, product_id: 7, quantity: 1, product: null },
      ],
    })
    expect(orderDelta).toEqual({
      updated: [{ id: 2, name: 'Latte', price: 4.5, stock: 25 }],
      deleted_ids: [],
    })

    // Incomplete mocked OrderOut falls back cleanly
    expect(extractOrderStockDelta({ id: 104 })).toBeNull()
    expect(
      extractOrderStockDelta({
        id: 104,
        items: [{ id: 1, quantity: 2, product: { name: 'Espresso' } }],
      })
    ).toBeNull()
  })

  it('formats currency values safely and falls back to $0.00', () => {
    expect(formatCurrency(0)).toBe('$0.00')
    expect(formatCurrency(11.75)).toBe('$11.75')
    expect(formatCurrency(3.5)).toBe('$3.50')
    expect(formatCurrency(undefined)).toBe('$0.00')
    expect(formatCurrency(null)).toBe('$0.00')
    expect(formatCurrency(Number.NaN)).toBe('$0.00')
  })

  it('preserves total_price across toOrderSummary, reconcileCreatedOrder, and reconcileCancelledOrder', () => {
    const summary = toOrderSummary({
      id: 50,
      status: 'pending',
      created_at: '2026-01-01T12:00:00Z',
      total_price: 11.75,
    })
    expect(summary?.total_price).toBe(11.75)

    const created = reconcileCreatedOrder(
      [],
      {
        id: 51,
        status: 'pending',
        created_at: '2026-01-01T12:01:00Z',
        total_price: 8.5,
      },
      { page: 1, pageSize: 20, statusFilter: '' }
    )
    expect(created[0].total_price).toBe(8.5)

    const cancelled = reconcileCancelledOrder(
      created,
      { order_id: 51 },
      { statusFilter: '' }
    )
    expect(cancelled[0].status).toBe('cancelled')
    expect(cancelled[0].total_price).toBe(8.5)
  })

  it('updates status in-place, removes mismatched rows, and inserts into matching page-1 filter via reconcileUpdatedOrder', () => {
    const base: OrderSummary[] = [
      {
        id: 12,
        status: 'pending',
        created_at: '2026-01-01T10:12:00Z',
        total_price: 7.0,
      },
      {
        id: 11,
        status: 'in_progress',
        created_at: '2026-01-01T10:11:00Z',
        total_price: 4.25,
      },
    ]

    const unfiltered = reconcileUpdatedOrder(
      base,
      {
        id: 12,
        status: 'in_progress',
        created_at: '2026-01-01T10:12:00Z',
        total_price: 7.0,
      },
      { page: 1, pageSize: 20, statusFilter: '' }
    )
    expect(unfiltered).toHaveLength(2)
    expect(unfiltered[0].status).toBe('in_progress')
    expect(unfiltered[0].total_price).toBe(7.0)

    const removed = reconcileUpdatedOrder(
      base,
      {
        id: 12,
        status: 'in_progress',
        created_at: '2026-01-01T10:12:00Z',
        total_price: 7.0,
      },
      { page: 1, pageSize: 20, statusFilter: 'pending' }
    )
    expect(removed.map((o) => o.id)).toEqual([11])

    const inserted = reconcileUpdatedOrder(
      [base[1]],
      {
        id: 12,
        status: 'in_progress',
        created_at: '2026-01-01T10:12:00Z',
        total_price: 7.0,
      },
      { page: 1, pageSize: 20, statusFilter: 'in_progress' }
    )
    expect(inserted.map((o) => o.id)).toEqual([12, 11])

    const duplicate = reconcileUpdatedOrder(
      inserted,
      {
        id: 12,
        status: 'in_progress',
        created_at: '2026-01-01T10:12:00Z',
        total_price: 7.0,
      },
      { page: 1, pageSize: 20, statusFilter: 'in_progress' }
    )
    expect(duplicate).toBe(inserted)
  })

  it('diverges on missing status: reconcileUpdatedOrder is a no-op while reconcileCancelledOrder defaults to cancelled', () => {
    const base: OrderSummary[] = [
      {
        id: 30,
        status: 'pending',
        created_at: '2026-01-01T10:30:00Z',
        total_price: 9.5,
      },
    ]

    expect(reconcileUpdatedOrder(base, { id: 30 })).toBe(base)
    expect(reconcileUpdatedOrder(base, { id: 30, status: '' })).toBe(base)
    expect(
      reconcileUpdatedOrder(base, { id: Number.NaN, status: 'completed' })
    ).toBe(base)

    const cancelledMissingStatus = reconcileCancelledOrder(base, { id: 30 })
    expect(cancelledMissingStatus).toEqual([
      {
        id: 30,
        status: 'cancelled',
        created_at: '2026-01-01T10:30:00Z',
        total_price: 9.5,
      },
    ])

    const cancelledEmptyStatus = reconcileCancelledOrder(base, {
      order_id: 30,
      status: '',
    })
    expect(cancelledEmptyStatus[0].status).toBe('cancelled')

    expect(
      reconcileCancelledOrder(base, { id: Number.POSITIVE_INFINITY })
    ).toBe(base)
  })
})

describe('payload extraction helpers', () => {
  it('extractOrderId resolves id before order_id by default and supports preferOrderId', () => {
    expect(extractOrderId({ id: 10, order_id: 20 })).toBe(10)
    expect(
      extractOrderId({ id: 10, order_id: 20 }, { preferOrderId: true })
    ).toBe(20)
    expect(extractOrderId({ order_id: 20 })).toBe(20)
    expect(extractOrderId({ id: 10 }, { preferOrderId: true })).toBe(10)
    expect(extractOrderId({ id: 0 })).toBe(0)
  })

  it('extractOrderId validates finite numbers and falls back across invalid primary values', () => {
    expect(extractOrderId({ id: Number.NaN, order_id: 42 })).toBe(42)
    expect(extractOrderId({ id: Number.POSITIVE_INFINITY, order_id: 42 })).toBe(
      42
    )
    expect(
      extractOrderId(
        { id: 42, order_id: Number.NEGATIVE_INFINITY },
        { preferOrderId: true }
      )
    ).toBe(42)
    expect(extractOrderId({ id: '10', order_id: '20' })).toBeNull()
    expect(extractOrderId({ id: Number.NaN })).toBeNull()
    expect(extractOrderId(null)).toBeNull()
    expect(extractOrderId(undefined)).toBeNull()
    expect(extractOrderId('123')).toBeNull()
    expect(extractOrderId([1, 2, 3])).toBeNull()
    expect(extractOrderId({})).toBeNull()
  })

  it('extractFiniteTotalPrice returns finite numbers and undefined otherwise', () => {
    expect(extractFiniteTotalPrice({ total_price: 0 })).toBe(0)
    expect(extractFiniteTotalPrice({ total_price: 12.5 })).toBe(12.5)
    expect(extractFiniteTotalPrice({ total_price: Number.NaN })).toBeUndefined()
    expect(
      extractFiniteTotalPrice({ total_price: Number.POSITIVE_INFINITY })
    ).toBeUndefined()
    expect(
      extractFiniteTotalPrice({ total_price: Number.NEGATIVE_INFINITY })
    ).toBeUndefined()
    expect(extractFiniteTotalPrice({ total_price: '12.5' })).toBeUndefined()
    expect(extractFiniteTotalPrice({})).toBeUndefined()
  })
})

describe('formatOrderStatus and ORDER_STATUS_OPTIONS', () => {
  it('formats all four canonical backend order statuses into plain-language labels', () => {
    expect(formatOrderStatus('pending')).toBe('Pending')
    expect(formatOrderStatus('in_progress')).toBe('In Progress')
    expect(formatOrderStatus('completed')).toBe('Completed')
    expect(formatOrderStatus('cancelled')).toBe('Cancelled')
  })

  it('handles case and whitespace variations for known statuses', () => {
    expect(formatOrderStatus('  IN_PROGRESS  ')).toBe('In Progress')
    expect(formatOrderStatus('Pending')).toBe('Pending')
  })

  it('falls back to title case with spaces for unknown status strings', () => {
    expect(formatOrderStatus('on_hold')).toBe('On Hold')
    expect(formatOrderStatus('ready_for_pickup')).toBe('Ready For Pickup')
    expect(formatOrderStatus('custom')).toBe('Custom')
    expect(formatOrderStatus('   ')).toBe('')
  })

  it('exports ORDER_STATUS_OPTIONS with raw enum values and formatted labels', () => {
    expect(ORDER_STATUS_OPTIONS).toEqual([
      { value: 'pending', label: 'Pending' },
      { value: 'in_progress', label: 'In Progress' },
      { value: 'completed', label: 'Completed' },
      { value: 'cancelled', label: 'Cancelled' },
    ])
  })
})
