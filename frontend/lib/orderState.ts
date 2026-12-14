export type OrderSummary = {
  id: number
  status: string
  created_at: string
  total_price?: number
}

export type OrderItemDetail = {
  id: number
  product_id?: number
  quantity: number
  subtotal?: number
  product?: {
    id: number
    name: string
    price?: number
    stock?: number
  }
}

export type OrderDetail = OrderSummary & {
  user_id?: number
  items: OrderItemDetail[]
}

export function formatCurrency(amount: number | null | undefined): string {
  const value =
    typeof amount === 'number' && Number.isFinite(amount) ? amount : 0
  return `$${value.toFixed(2)}`
}

export type ReconcileOptions = {
  page?: number
  pageSize?: number
  statusFilter?: string
  dateFilter?: string
  hasMore?: boolean
}

function compareOrderSummariesDesc(a: OrderSummary, b: OrderSummary): number {
  const timeA = Date.parse(a.created_at)
  const timeB = Date.parse(b.created_at)
  if (!Number.isNaN(timeA) && !Number.isNaN(timeB) && timeA !== timeB) {
    return timeB - timeA
  }
  if (a.created_at !== b.created_at) {
    return a.created_at > b.created_at ? -1 : 1
  }
  return b.id - a.id
}

function insertDescending(
  orders: OrderSummary[],
  summary: OrderSummary,
  pageSize?: number
): OrderSummary[] {
  const insertAt = orders.findIndex(
    (o) => compareOrderSummariesDesc(summary, o) <= 0
  )
  const next =
    insertAt === -1
      ? [...orders, summary]
      : [...orders.slice(0, insertAt), summary, ...orders.slice(insertAt)]
  if (pageSize && next.length > pageSize) {
    return next.slice(0, pageSize)
  }
  return next
}

function extractFiniteTotalPrice(
  record: Record<string, unknown>
): number | undefined {
  return typeof record.total_price === 'number' &&
    Number.isFinite(record.total_price)
    ? record.total_price
    : undefined
}

export type OrderStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled'

const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  pending: 'Pending',
  in_progress: 'In Progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
}

export const ORDER_STATUS_OPTIONS: ReadonlyArray<{
  value: OrderStatus
  label: string
}> = [
  { value: 'pending', label: ORDER_STATUS_LABELS.pending },
  { value: 'in_progress', label: ORDER_STATUS_LABELS.in_progress },
  { value: 'completed', label: ORDER_STATUS_LABELS.completed },
  { value: 'cancelled', label: ORDER_STATUS_LABELS.cancelled },
]

export function formatOrderStatus(status: string): string {
  const normalized = status.trim().toLowerCase()
  if (!normalized) {
    return ''
  }
  if (normalized in ORDER_STATUS_LABELS) {
    return ORDER_STATUS_LABELS[normalized as OrderStatus]
  }
  return normalized
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

const STATUS_RANK: Record<string, number> = {
  pending: 0,
  in_progress: 1,
  completed: 2,
  cancelled: 3,
}

export function toOrderSummary(raw: unknown): OrderSummary | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const record = raw as Record<string, unknown>
  if (typeof record.id !== 'number') {
    return null
  }
  if (typeof record.created_at !== 'string' || !record.created_at) {
    return null
  }
  const summary: OrderSummary = {
    id: record.id,
    status:
      typeof record.status === 'string' && record.status
        ? record.status
        : 'pending',
    created_at: record.created_at,
  }
  const totalPrice = extractFiniteTotalPrice(record)
  if (totalPrice !== undefined) {
    summary.total_price = totalPrice
  }
  return summary
}

/**
 * Reconciles an order summary from POST /orders or a `new_order` Socket.IO event
 * into the existing summary list without duplicates or regressing a newer status.
 */
export function reconcileCreatedOrder(
  orders: OrderSummary[],
  payload: unknown,
  options?: ReconcileOptions
): OrderSummary[] {
  const summary = toOrderSummary(payload)
  if (!summary) {
    return orders
  }

  const existingIndex = orders.findIndex((o) => o.id === summary.id)
  if (existingIndex === -1) {
    if ((options?.page ?? 1) > 1) {
      return orders
    }
    if (options?.statusFilter && summary.status !== options.statusFilter) {
      return orders
    }
    if (
      options?.dateFilter &&
      summary.created_at.slice(0, 10) !== options.dateFilter
    ) {
      return orders
    }
    return insertDescending(orders, summary, options?.pageSize)
  }

  const existing = orders[existingIndex]
  const existingRank = STATUS_RANK[existing.status] ?? -1
  const incomingRank = STATUS_RANK[summary.status] ?? -1
  const nextStatus =
    existingRank > incomingRank ? existing.status : summary.status
  const nextTotalPrice =
    summary.total_price !== undefined
      ? summary.total_price
      : existing.total_price

  if (
    existing.status === nextStatus &&
    existing.created_at === summary.created_at &&
    existing.total_price === nextTotalPrice
  ) {
    return orders
  }

  const next = [...orders]
  const updatedRow: OrderSummary = {
    id: existing.id,
    status: nextStatus,
    created_at: summary.created_at || existing.created_at,
  }
  if (nextTotalPrice !== undefined) {
    updatedRow.total_price = nextTotalPrice
  }
  next[existingIndex] = updatedRow
  return next
}

/**
 * Reconciles an order status update from PUT /orders/{id} or an `order_updated`
 * Socket.IO event, updating matching rows in place, removing rows that no longer
 * match an active statusFilter, or inserting newly matching rows on page 1.
 */
export function reconcileUpdatedOrder(
  orders: OrderSummary[],
  payload: unknown,
  options?: ReconcileOptions
): OrderSummary[] {
  if (!payload || typeof payload !== 'object') {
    return orders
  }

  const record = payload as Record<string, unknown>
  const rawId =
    typeof record.id === 'number'
      ? record.id
      : typeof record.order_id === 'number'
        ? record.order_id
        : null
  const nextStatus =
    typeof record.status === 'string' && record.status ? record.status : null

  if (rawId === null || nextStatus === null) {
    return orders
  }

  const incomingCreatedAt =
    typeof record.created_at === 'string' && record.created_at
      ? record.created_at
      : null
  const incomingTotalPrice = extractFiniteTotalPrice(record)

  const existingIndex = orders.findIndex((o) => o.id === rawId)
  if (existingIndex !== -1) {
    if (options?.statusFilter && nextStatus !== options.statusFilter) {
      return [
        ...orders.slice(0, existingIndex),
        ...orders.slice(existingIndex + 1),
      ]
    }
    const existing = orders[existingIndex]
    const resolvedCreatedAt = incomingCreatedAt ?? existing.created_at
    const resolvedTotalPrice =
      incomingTotalPrice !== undefined
        ? incomingTotalPrice
        : existing.total_price
    if (
      existing.status === nextStatus &&
      existing.created_at === resolvedCreatedAt &&
      existing.total_price === resolvedTotalPrice
    ) {
      return orders
    }
    const next = [...orders]
    const updatedRow: OrderSummary = {
      id: existing.id,
      status: nextStatus,
      created_at: resolvedCreatedAt,
    }
    if (resolvedTotalPrice !== undefined) {
      updatedRow.total_price = resolvedTotalPrice
    }
    next[existingIndex] = updatedRow
    return next
  }

  if (incomingCreatedAt) {
    if ((options?.page ?? 1) > 1) {
      return orders
    }
    if (options?.statusFilter && nextStatus !== options.statusFilter) {
      return orders
    }
    if (
      options?.dateFilter &&
      incomingCreatedAt.slice(0, 10) !== options.dateFilter
    ) {
      return orders
    }
    const candidate: OrderSummary = {
      id: rawId,
      status: nextStatus,
      created_at: incomingCreatedAt,
    }
    if (incomingTotalPrice !== undefined) {
      candidate.total_price = incomingTotalPrice
    }
    const pageFull =
      Boolean(options?.hasMore) ||
      Boolean(options?.pageSize && orders.length >= options.pageSize)
    if (pageFull && orders.length > 0) {
      const oldestOnPage = orders[orders.length - 1]
      if (compareOrderSummariesDesc(candidate, oldestOnPage) > 0) {
        return orders
      }
    }
    return insertDescending(orders, candidate, options?.pageSize)
  }

  return orders
}

/**
 * Reconciles an order cancellation from POST /orders/{id}/cancel or an
 * `order_cancelled` Socket.IO event without duplicating rows.
 */
export function reconcileCancelledOrder(
  orders: OrderSummary[],
  payload: unknown,
  options?: ReconcileOptions
): OrderSummary[] {
  if (!payload || typeof payload !== 'object') {
    return orders
  }

  const record = payload as Record<string, unknown>
  const rawId =
    typeof record.id === 'number'
      ? record.id
      : typeof record.order_id === 'number'
        ? record.order_id
        : null

  if (rawId === null) {
    return orders
  }

  const nextStatus =
    typeof record.status === 'string' && record.status
      ? record.status
      : 'cancelled'
  const incomingCreatedAt =
    typeof record.created_at === 'string' && record.created_at
      ? record.created_at
      : null
  const incomingTotalPrice = extractFiniteTotalPrice(record)

  const existingIndex = orders.findIndex((o) => o.id === rawId)
  if (existingIndex !== -1) {
    if (options?.statusFilter && nextStatus !== options.statusFilter) {
      return [
        ...orders.slice(0, existingIndex),
        ...orders.slice(existingIndex + 1),
      ]
    }
    const existing = orders[existingIndex]
    const resolvedCreatedAt = incomingCreatedAt ?? existing.created_at
    const resolvedTotalPrice =
      incomingTotalPrice !== undefined
        ? incomingTotalPrice
        : existing.total_price
    if (
      existing.status === nextStatus &&
      existing.created_at === resolvedCreatedAt &&
      existing.total_price === resolvedTotalPrice
    ) {
      return orders
    }
    const next = [...orders]
    const updatedRow: OrderSummary = {
      id: existing.id,
      status: nextStatus,
      created_at: resolvedCreatedAt,
    }
    if (resolvedTotalPrice !== undefined) {
      updatedRow.total_price = resolvedTotalPrice
    }
    next[existingIndex] = updatedRow
    return next
  }

  if (incomingCreatedAt) {
    if ((options?.page ?? 1) > 1) {
      return orders
    }
    if (options?.statusFilter && nextStatus !== options.statusFilter) {
      return orders
    }
    if (
      options?.dateFilter &&
      incomingCreatedAt.slice(0, 10) !== options.dateFilter
    ) {
      return orders
    }
    const candidate: OrderSummary = {
      id: rawId,
      status: nextStatus,
      created_at: incomingCreatedAt,
    }
    if (incomingTotalPrice !== undefined) {
      candidate.total_price = incomingTotalPrice
    }
    const pageFull =
      Boolean(options?.hasMore) ||
      Boolean(options?.pageSize && orders.length >= options.pageSize)
    if (pageFull && orders.length > 0) {
      const oldestOnPage = orders[orders.length - 1]
      if (compareOrderSummariesDesc(candidate, oldestOnPage) > 0) {
        return orders
      }
    }
    return insertDescending(orders, candidate, options?.pageSize)
  }

  return orders
}

export type ProductItem = {
  id: number
  name: string
  price: number
  stock: number
}

export type StockDelta = {
  updated: ProductItem[]
  deleted_ids: number[]
}

export function toProductItem(raw: unknown): ProductItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const record = raw as Record<string, unknown>
  if (typeof record.id !== 'number' || !Number.isFinite(record.id)) {
    return null
  }
  if (typeof record.name !== 'string') {
    return null
  }
  if (typeof record.price !== 'number' || !Number.isFinite(record.price)) {
    return null
  }
  if (typeof record.stock !== 'number' || !Number.isFinite(record.stock)) {
    return null
  }
  return {
    id: record.id,
    name: record.name,
    price: record.price,
    stock: record.stock,
  }
}

export function hasDeleteDetail(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return false
  }
  const detail = (raw as Record<string, unknown>).detail
  return typeof detail === 'string' && detail.trim().length > 0
}

/**
 * Validates a `stock_update` Socket.IO delta payload (`{ updated, deleted_ids }`).
 * Returns `null` when payload is missing or contains invalid product/id entries so
 * callers can fall back to `GET /inventory`.
 */
export function parseStockDelta(payload: unknown): StockDelta | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null
  }
  const record = payload as Record<string, unknown>
  const hasUpdated = 'updated' in record
  const hasDeleted = 'deleted_ids' in record
  if (!hasUpdated && !hasDeleted) {
    return null
  }

  const updated: ProductItem[] = []
  if (hasUpdated) {
    if (!Array.isArray(record.updated)) {
      return null
    }
    for (const entry of record.updated) {
      const parsed = toProductItem(entry)
      if (!parsed) {
        return null
      }
      updated.push(parsed)
    }
  }

  const deleted_ids: number[] = []
  if (hasDeleted) {
    if (!Array.isArray(record.deleted_ids)) {
      return null
    }
    for (const id of record.deleted_ids) {
      if (typeof id !== 'number' || !Number.isFinite(id)) {
        return null
      }
      deleted_ids.push(id)
    }
  }

  return { updated, deleted_ids }
}

/**
 * Extracts deduplicated `ProductOut` items from an `OrderOut` response
 * (`POST /orders` or `POST /orders/{id}/cancel`). Returns `null` when the
 * response lacks authoritative `items[].product` fields so callers fall back
 * to `GET /inventory`.
 */
export function extractOrderStockDelta(payload: unknown): StockDelta | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null
  }
  const record = payload as Record<string, unknown>
  if (typeof record.id !== 'number' || !Array.isArray(record.items)) {
    return null
  }

  const byId = new Map<number, ProductItem>()
  for (const rawItem of record.items) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      return null
    }
    const itemRecord = rawItem as Record<string, unknown>
    // Partial cancel restock sets `product: null` when a product row was deleted
    if (
      itemRecord.product === null &&
      typeof itemRecord.product_id === 'number'
    ) {
      continue
    }
    const prod = toProductItem(itemRecord.product)
    if (!prod) {
      return null
    }
    byId.set(prod.id, prod)
  }

  return {
    updated: Array.from(byId.values()),
    deleted_ids: [],
  }
}

export type ReconcileProductsOptions = {
  appendUnseen?: boolean
}

/**
 * Purely merges `StockDelta` into `products`:
 * - Updates matching products in place when values changed, preserving object
 *   identity for unchanged products (and returning `products` unchanged when
 *   the delta is a no-op).
 * - Optionally appends unseen products from `delta.updated` in arrival order
 *   when `options.appendUnseen` is not `false`.
 * - Removes any product whose `id` is in `delta.deleted_ids`.
 */
export function reconcileProductsDelta<T extends ProductItem>(
  products: T[],
  delta: StockDelta,
  options?: ReconcileProductsOptions
): T[] {
  const appendUnseen = options?.appendUnseen ?? true
  const deletedSet = new Set<number>(delta.deleted_ids)
  const updatedById = new Map<number, ProductItem>()
  for (const item of delta.updated) {
    if (!deletedSet.has(item.id)) {
      updatedById.set(item.id, item)
    }
  }

  if (deletedSet.size === 0 && updatedById.size === 0) {
    return products
  }

  let changed = false
  const seenIds = new Set<number>()
  const next: T[] = []

  for (const existing of products) {
    if (deletedSet.has(existing.id)) {
      changed = true
      continue
    }
    const incoming = updatedById.get(existing.id)
    if (!incoming) {
      next.push(existing)
      continue
    }
    seenIds.add(existing.id)
    if (
      existing.name === incoming.name &&
      existing.price === incoming.price &&
      existing.stock === incoming.stock
    ) {
      next.push(existing)
    } else {
      next.push({
        ...existing,
        id: incoming.id,
        name: incoming.name,
        price: incoming.price,
        stock: incoming.stock,
      })
      changed = true
    }
  }

  if (appendUnseen) {
    for (const incoming of Array.from(updatedById.values())) {
      if (!seenIds.has(incoming.id)) {
        next.push({
          id: incoming.id,
          name: incoming.name,
          price: incoming.price,
          stock: incoming.stock,
        } as T)
        changed = true
      }
    }
  }

  return changed ? next : products
}
