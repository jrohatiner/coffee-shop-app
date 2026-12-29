'use client'
import { useAuth } from '../hooks/useAuth'
import {
  memo,
  RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import api from '../lib/api'
import { formatOrderDate } from '../lib/dateFormat'
import { toast } from '../components/ui/use-toast'
import Button from '../components/ui/Button'
import ConfirmDialog from '../components/ui/ConfirmDialog'
import { FocusHandoffHandle, useFocusHandoff } from '../hooks/useFocusHandoff'
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableRowHeader,
  TableCell,
} from '../components/ui/Table'
import LiveSyncBanner from '../components/LiveSyncBanner'
import OrderDetailModal from '../components/OrderDetailModal'
import {
  detachSocketListener,
  SocketConnectionStatus,
  useSocket,
  useSocketStatus,
} from '../hooks/useSocket'
import {
  shouldTrackLocalEcho,
  useLocalEchoSuppression,
} from '../hooks/useLocalEchoSuppression'
import { useSubmitGuard } from '../hooks/useSubmitGuard'
import { isCanceledRequest, useLatestRequest } from '../hooks/useLatestRequest'
import { useCursorPagination } from '../hooks/useCursorPagination'
import { parsePaginationHeaders } from '../lib/pagination'
import Input from '../components/ui/Input'
import Select from '../components/ui/Select'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import OrderStatusBadge from '../components/ui/OrderStatusBadge'
import PaginationControls from '../components/ui/PaginationControls'
import type { Socket } from 'socket.io-client'
import {
  extractOrderId,
  extractOrderStockDelta,
  formatCurrency,
  ORDER_STATUS_OPTIONS,
  OrderDetail,
  OrderSummary,
  parseStockDelta,
  ProductItem,
  reconcileCancelledOrder,
  reconcileCreatedOrder,
  reconcileProductsDelta,
  reconcileUpdatedOrder,
  StockDelta,
  toOrderSummary,
} from '../lib/orderState'
import {
  getApiErrorDetail,
  getApiErrorStatus,
  OrderItemOut,
  OrderStatus,
  unrefTimer,
} from '../types/api'

export type Product = ProductItem
export type Order = OrderSummary & { items?: OrderItemOut[] }

const PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const
const DEFAULT_PAGE_SIZE = 20
const PRODUCTS_PAGE_SIZE = 20
const PRODUCT_SEARCH_DEBOUNCE_MS = 250
const PICKER_ROW_STRIDE_PX = 70
const PICKER_DEFAULT_VIEWPORT_PX = 320
const PICKER_OVERSCAN = 3
const PICKER_DEFAULT_VISIBLE_ROWS =
  Math.ceil(PICKER_DEFAULT_VIEWPORT_PX / PICKER_ROW_STRIDE_PX) + 1

export const ProductOrderRow = memo(function ProductOrderRow({
  product,
  quantity,
  onChangeQty,
}: {
  product: Product
  quantity: number
  onChangeQty: (pid: number, qty: number) => void
}) {
  const baseId = useId()
  const headingId = `${baseId}-heading`
  const qtyLabelId = `${baseId}-qty-label`
  const qtyInputId = `${baseId}-qty`
  const stockErrorId = `${baseId}-stock-error`

  const isOutOfStock = product.stock <= 0
  const exceedsStock = quantity > product.stock
  const atMaxStock = !isOutOfStock && quantity === product.stock
  const stockError = exceedsStock
    ? isOutOfStock
      ? 'Out of stock (0 available).'
      : `Only ${product.stock} available.`
    : undefined

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border rounded p-2">
      <div className="flex flex-col min-w-0 break-words">
        <div className="flex flex-wrap items-center gap-2">
          <span
            id={headingId}
            className={
              isOutOfStock
                ? 'font-medium text-ink-subtle break-words'
                : 'font-medium break-words'
            }
          >
            {product.name}
          </span>
          {isOutOfStock && (
            <span className="inline-flex items-center rounded border border-subtle bg-surface-hover px-2 py-0.5 text-xs font-medium text-ink-muted">
              Out of stock
            </span>
          )}
        </div>
        <span className="text-sm text-ink-subtle break-words tabular-nums">
          {isOutOfStock
            ? `$${product.price.toFixed(2)}`
            : `$${product.price.toFixed(2)} · stock ${product.stock}`}
        </span>
        {!exceedsStock && atMaxStock && (
          <span className="text-xs text-ink-subtle">
            Max {product.stock} available
          </span>
        )}
        {stockError && (
          <div className="flex flex-wrap items-center gap-2 mt-0.5">
            <span
              id={stockErrorId}
              className="text-xs font-medium text-danger-ink-strong"
            >
              {stockError}
            </span>
            {isOutOfStock && quantity > 0 && (
              <button
                type="button"
                onClick={() => onChangeQty(product.id, 0)}
                className="text-xs font-medium text-accent-solid underline hover:text-accent-solid-hover"
              >
                Remove
              </button>
            )}
          </div>
        )}
      </div>
      <Input
        id={qtyInputId}
        label="Qty"
        labelId={qtyLabelId}
        wrapperClassName="flex items-center gap-2 shrink-0"
        labelClassName={
          isOutOfStock
            ? 'inline text-sm font-normal text-ink-disabled'
            : 'inline text-sm font-normal'
        }
        aria-labelledby={`${headingId} ${qtyLabelId}`}
        aria-invalid={exceedsStock ? 'true' : undefined}
        aria-describedby={stockError ? stockErrorId : undefined}
        type="number"
        min={0}
        max={Math.max(0, product.stock)}
        disabled={isOutOfStock}
        value={quantity}
        onChange={(e) => {
          if (isOutOfStock) return
          const parsed = parseInt(
            (e.target as HTMLInputElement).value || '0',
            10
          )
          onChangeQty(product.id, Number.isNaN(parsed) ? 0 : parsed)
        }}
        className={
          isOutOfStock
            ? 'w-20 bg-surface-hover text-ink-disabled cursor-not-allowed'
            : 'w-20'
        }
      />
    </div>
  )
})

export const ProductPickerRow = ProductOrderRow

const ProductPickerList = memo(function ProductPickerList({
  products,
  cart,
  onChangeQty,
}: {
  products: Product[]
  cart: Record<number, number>
  onChangeQty: (pid: number, qty: number) => void
}) {
  const [windowAnchor, setWindowAnchor] = useState<{
    firstRow: number
    visibleRows: number
  }>({
    firstRow: 0,
    visibleRows: PICKER_DEFAULT_VISIBLE_ROWS,
  })

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const el = (e.currentTarget ?? e.target) as {
      scrollTop?: number
      clientHeight?: number
    } | null
    const rawScrollTop =
      typeof el?.scrollTop === 'number' && Number.isFinite(el.scrollTop)
        ? Math.max(0, el.scrollTop)
        : 0
    const viewportPx =
      typeof el?.clientHeight === 'number' && el.clientHeight > 0
        ? el.clientHeight
        : PICKER_DEFAULT_VIEWPORT_PX
    const nextFirstRow = Math.floor(rawScrollTop / PICKER_ROW_STRIDE_PX)
    const nextVisibleRows = Math.ceil(viewportPx / PICKER_ROW_STRIDE_PX) + 1

    setWindowAnchor((prev) =>
      prev.firstRow === nextFirstRow && prev.visibleRows === nextVisibleRows
        ? prev
        : { firstRow: nextFirstRow, visibleRows: nextVisibleRows }
    )
  }, [])

  const totalCount = products.length
  const maxFirstRow = Math.max(0, totalCount - 1)
  const clampedFirstRow = Math.min(windowAnchor.firstRow, maxFirstRow)
  const startIndex =
    totalCount === 0 ? 0 : Math.max(0, clampedFirstRow - PICKER_OVERSCAN)
  const endIndex =
    totalCount === 0
      ? 0
      : Math.min(
          totalCount,
          clampedFirstRow + windowAnchor.visibleRows + PICKER_OVERSCAN
        )

  const visibleProducts = useMemo(
    () => products.slice(startIndex, endIndex),
    [products, startIndex, endIndex]
  )

  const topPad = startIndex * PICKER_ROW_STRIDE_PX
  const bottomPad = (totalCount - endIndex) * PICKER_ROW_STRIDE_PX
  const spacerStyle =
    topPad > 0 || bottomPad > 0
      ? { paddingTop: `${topPad}px`, paddingBottom: `${bottomPad}px` }
      : undefined

  return (
    <div onScroll={handleScroll} className="max-h-80 overflow-auto pr-2">
      <div className="flex flex-col gap-2" style={spacerStyle}>
        {visibleProducts.map((p) => (
          <ProductOrderRow
            key={p.id}
            product={p}
            quantity={cart[p.id] ?? 0}
            onChangeQty={onChangeQty}
          />
        ))}
      </div>
    </div>
  )
})

const CartSummary = memo(function CartSummary({
  cartLines,
  cartTotal,
}: {
  cartLines: { product: Product; quantity: number; subtotal: number }[]
  cartTotal: number
}) {
  return (
    <div className="border rounded p-3 flex flex-col gap-2">
      <div className="font-medium">Cart</div>
      <ul className="flex flex-col gap-1">
        {cartLines.map(({ product: p, quantity: qty, subtotal }) => (
          <li
            key={p.id}
            className="flex flex-wrap items-center justify-between gap-2 text-sm"
          >
            <span className="min-w-0 break-words">
              {p.name} × {qty}
            </span>
            <span className="font-medium">{formatCurrency(subtotal)}</span>
          </li>
        ))}
        {cartLines.length === 0 && (
          <li className="text-ink-subtle text-sm">No items added</li>
        )}
      </ul>
      <div className="flex items-center justify-between border-t pt-2 font-semibold">
        <span>Total</span>
        <span>{formatCurrency(cartTotal)}</span>
      </div>
    </div>
  )
})

export const OrderCreator = memo(function OrderCreator({
  products,
  isProductsLoading = false,
  productsError = null,
  onRetryProducts,
  productSearch = '',
  onProductSearchChange,
  productsHasMore = false,
  isLoadingMoreProducts = false,
  onLoadMoreProducts,
  lastStockDelta = null,
  authoritativeCatalogIds = null,
  onOrderCreated,
  onSubmitOrder,
}: {
  products: Product[]
  isProductsLoading?: boolean
  productsError?: string | null
  onRetryProducts?: () => void
  productSearch?: string
  onProductSearchChange?: (value: string) => void
  productsHasMore?: boolean
  isLoadingMoreProducts?: boolean
  onLoadMoreProducts?: () => void
  lastStockDelta?: StockDelta | null
  authoritativeCatalogIds?: Set<number> | null
  onOrderCreated: () => void | Promise<unknown>
  onSubmitOrder?: (payload: {
    status: OrderStatus
    items: { product_id: number; quantity: number }[]
  }) => Promise<boolean | void>
}) {
  const [cart, setCart] = useState<Record<number, number>>({})
  const [cartProducts, setCartProducts] = useState<Record<number, Product>>({})
  const [orderError, setOrderError] = useState<string | null>(null)
  const { isSubmitting, run } = useSubmitGuard()

  const cartRef = useRef(cart)
  cartRef.current = cart

  useEffect(() => {
    if (!lastStockDelta) return
    const deletedSet = new Set<number>(lastStockDelta.deleted_ids)
    const updatedById = new Map<number, Product>(
      lastStockDelta.updated
        .filter((p) => !deletedSet.has(p.id))
        .map((p) => [p.id, p])
    )
    if (deletedSet.size > 0) {
      setCart((prev) => {
        let changed = false
        const next: Record<number, number> = {}
        for (const [pidStr, qty] of Object.entries(prev)) {
          const pid = Number(pidStr)
          if (deletedSet.has(pid)) {
            changed = true
          } else {
            next[pid] = qty
          }
        }
        return changed ? next : prev
      })
    }
    if (deletedSet.size > 0 || updatedById.size > 0) {
      setCartProducts((prev) => {
        let changed = false
        const next: Record<number, Product> = {}
        for (const [pidStr, existing] of Object.entries(prev)) {
          const pid = Number(pidStr)
          if (deletedSet.has(pid)) {
            changed = true
            continue
          }
          const incoming = updatedById.get(pid)
          if (
            incoming &&
            (incoming.name !== existing.name ||
              incoming.price !== existing.price ||
              incoming.stock !== existing.stock)
          ) {
            next[pid] = incoming
            changed = true
          } else {
            next[pid] = existing
          }
        }
        return changed ? next : prev
      })
    }
  }, [lastStockDelta])

  useEffect(() => {
    if (!authoritativeCatalogIds) return
    setCartProducts((prev) => {
      let changed = false
      const next: Record<number, Product> = {}
      for (const [pidStr, prod] of Object.entries(prev)) {
        const pid = Number(pidStr)
        if (authoritativeCatalogIds.has(pid)) {
          next[pid] = prod
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [authoritativeCatalogIds])

  const productById = useMemo(() => {
    const map = new Map<number, Product>()
    for (const [idStr, prod] of Object.entries(cartProducts)) {
      map.set(Number(idStr), prod)
    }
    for (const p of products) {
      map.set(p.id, p)
    }
    return map
  }, [cartProducts, products])

  const productByIdRef = useRef(productById)
  productByIdRef.current = productById

  const cartLines = useMemo(() => {
    const lines: { product: Product; quantity: number; subtotal: number }[] = []
    for (const [pid, qty] of Object.entries(cart)) {
      const p = productById.get(Number(pid))
      if (!p) continue
      lines.push({
        product: p,
        quantity: qty,
        subtotal: p.price * qty,
      })
    }
    return lines
  }, [cart, productById])

  const cartTotal = useMemo(
    () => cartLines.reduce((sum, line) => sum + line.subtotal, 0),
    [cartLines]
  )

  const setQty = useCallback((pid: number, qty: number) => {
    const rawQty = Number.isNaN(qty) ? 0 : qty
    const product = productByIdRef.current.get(pid)
    const maxStock = product ? Math.max(0, product.stock) : rawQty
    const normalizedQty =
      rawQty <= 0 ? 0 : Math.min(Math.floor(rawQty), maxStock)
    if (normalizedQty > 0) {
      setOrderError((prev) => (prev ? null : prev))
    }
    setCart((prev) => {
      if (normalizedQty <= 0) {
        if (!(pid in prev)) return prev
        const next = { ...prev }
        delete next[pid]
        return next
      }
      if (prev[pid] === normalizedQty) return prev
      return { ...prev, [pid]: normalizedQty }
    })
    setCartProducts((prev) => {
      if (normalizedQty <= 0) {
        if (!(pid in prev)) return prev
        const next = { ...prev }
        delete next[pid]
        return next
      }
      const match = productByIdRef.current.get(pid)
      if (!match || prev[pid] === match) return prev
      return { ...prev, [pid]: match }
    })
  }, [])

  const createOrder = useCallback(() => {
    return run(async () => {
      setOrderError(null)
      const currentCart = cartRef.current
      const currentProducts = productByIdRef.current
      const items = Object.entries(currentCart).map(
        ([product_id, quantity]) => ({
          product_id: Number(product_id),
          quantity: Number(quantity),
        })
      )
      if (items.length === 0) {
        setOrderError(
          'Add at least one item with a quantity greater than 0 before creating an order.'
        )
        toast({ title: 'Add at least one item', variant: 'destructive' })
        return
      }
      for (const item of items) {
        const prod = currentProducts.get(item.product_id)
        if (!prod) {
          const message = `Product #${item.product_id} is no longer available.`
          setOrderError(message)
          toast({
            title: 'Error',
            description: message,
            variant: 'destructive',
          })
          return
        }
        if (prod.stock <= 0) {
          const message = `${prod.name} is out of stock. Remove it before creating an order.`
          setOrderError(message)
          toast({
            title: 'Out of stock',
            description: message,
            variant: 'destructive',
          })
          return
        }
        if (item.quantity > prod.stock) {
          const message = `Insufficient stock for ${prod.name}. Available: ${prod.stock}, requested: ${item.quantity}.`
          setOrderError(message)
          toast({
            title: 'Insufficient stock',
            description: message,
            variant: 'destructive',
          })
          return
        }
      }
      try {
        let reconciledInPlace = false
        if (onSubmitOrder) {
          reconciledInPlace =
            (await onSubmitOrder({ status: 'pending', items })) === true
        } else {
          await api.post('/orders/', { status: 'pending', items })
        }
        setOrderError(null)
        toast({ title: 'Order created' })
        setCart({})
        setCartProducts({})
        if (!reconciledInPlace) {
          await onOrderCreated()
        }
      } catch (e: unknown) {
        const detail = getApiErrorDetail(e, 'Failed to create order')
        setOrderError(detail)
        toast({
          title: 'Error',
          description: detail,
          variant: 'destructive',
        })
      }
    })
  }, [onOrderCreated, onSubmitOrder, run])

  return (
    <div className="w-full min-w-0 order-creator-container">
      <section className="border rounded p-4 flex flex-col gap-3 max-w-3xl">
        <h2 className="font-semibold text-lg">Create New Order</h2>
        <div className="order-creator-grid gap-4">
          <div className="flex flex-col gap-2">
            <div className="font-medium">Pick Products</div>
            {onProductSearchChange && (
              <Input
                id="order-product-search"
                label="Search products"
                type="search"
                placeholder="Filter products by name..."
                value={productSearch}
                onChange={(e) =>
                  onProductSearchChange((e.target as HTMLInputElement).value)
                }
              />
            )}
            {isProductsLoading && !productsError && (
              <div
                role="status"
                aria-live="polite"
                className="text-sm text-ink-muted"
              >
                Loading products...
              </div>
            )}
            {productsError && (
              <FormErrorBanner
                message={productsError}
                onRetry={onRetryProducts}
                isRetrying={isProductsLoading}
              />
            )}
            {!isProductsLoading && !productsError && products.length === 0 && (
              <div
                role="status"
                aria-live="polite"
                className="text-sm text-ink-muted"
              >
                {productSearch.trim()
                  ? 'No matching products.'
                  : 'No products available.'}
              </div>
            )}
            {!productsError && (
              <ProductPickerList
                products={products}
                cart={cart}
                onChangeQty={setQty}
              />
            )}
            {!productsError && productsHasMore && onLoadMoreProducts && (
              <Button
                type="button"
                disabled={isLoadingMoreProducts}
                className="self-start disabled:opacity-50 disabled:pointer-events-none"
                onClick={onLoadMoreProducts}
              >
                {isLoadingMoreProducts
                  ? 'Loading more...'
                  : 'Load more products'}
              </Button>
            )}
          </div>

          <div className="flex flex-col gap-3">
            <CartSummary cartLines={cartLines} cartTotal={cartTotal} />

            <FormErrorBanner id="orders-form-error" message={orderError} />
            <Button
              variant="primary"
              className="self-start"
              isLoading={isSubmitting}
              loadingText="Creating Order..."
              onClick={createOrder}
            >
              Create Order
            </Button>
          </div>
        </div>
      </section>
    </div>
  )
})

export const OrderRow = memo(function OrderRow({
  order,
  formattedCreatedAt,
  onSelect,
  onUpdateStatus,
  onCancel,
  onRegisterViewButton,
  onRegisterStartButton,
  onRegisterCompleteButton,
  onRegisterCancelButton,
}: {
  order: OrderSummary
  formattedCreatedAt?: string
  onSelect: (order: OrderSummary) => void
  onUpdateStatus?: (id: number, status: 'in_progress' | 'completed') => void
  onCancel: (id: number) => void
  onRegisterViewButton?: (id: number, el: HTMLButtonElement | null) => void
  onRegisterStartButton?: (id: number, el: HTMLButtonElement | null) => void
  onRegisterCompleteButton?: (id: number, el: HTMLButtonElement | null) => void
  onRegisterCancelButton?: (id: number, el: HTMLButtonElement | null) => void
}) {
  const contextLabel = `order #${order.id}`
  const displayDate = useMemo(
    () => formattedCreatedAt ?? formatOrderDate(order.created_at),
    [formattedCreatedAt, order.created_at]
  )
  const setViewButtonRef = useCallback(
    (el: HTMLButtonElement | null) => {
      onRegisterViewButton?.(order.id, el)
    },
    [onRegisterViewButton, order.id]
  )
  const setStartButtonRef = useCallback(
    (el: HTMLButtonElement | null) => {
      onRegisterStartButton?.(order.id, el)
    },
    [onRegisterStartButton, order.id]
  )
  const setCompleteButtonRef = useCallback(
    (el: HTMLButtonElement | null) => {
      onRegisterCompleteButton?.(order.id, el)
    },
    [onRegisterCompleteButton, order.id]
  )
  const setCancelButtonRef = useCallback(
    (el: HTMLButtonElement | null) => {
      onRegisterCancelButton?.(order.id, el)
    },
    [onRegisterCancelButton, order.id]
  )

  return (
    <TableRow>
      <TableRowHeader mobileLabel="ID">{order.id}</TableRowHeader>
      <TableCell mobileLabel="Status">
        <OrderStatusBadge status={order.status} />
      </TableCell>
      <TableCell mobileLabel="Created">{displayDate}</TableCell>
      <TableCell mobileLabel="Total">
        {formatCurrency(order.total_price)}
      </TableCell>
      <TableCell mobileLabel="Actions">
        <div className="flex flex-wrap gap-2">
          <Button
            ref={setViewButtonRef}
            contextLabel={contextLabel}
            onClick={() => onSelect(order)}
          >
            View
          </Button>
          {order.status === 'pending' && onUpdateStatus && (
            <Button
              ref={setStartButtonRef}
              contextLabel={contextLabel}
              onClick={() => onUpdateStatus(order.id, 'in_progress')}
            >
              Start
            </Button>
          )}
          {order.status === 'in_progress' && onUpdateStatus && (
            <Button
              ref={setCompleteButtonRef}
              contextLabel={contextLabel}
              onClick={() => onUpdateStatus(order.id, 'completed')}
            >
              Complete
            </Button>
          )}
          {order.status !== 'cancelled' && order.status !== 'completed' && (
            <Button
              ref={setCancelButtonRef}
              variant="destructive"
              contextLabel={contextLabel}
              onClick={() => onCancel(order.id)}
            >
              Cancel
            </Button>
          )}
        </div>
      </TableCell>
    </TableRow>
  )
})

export const OrdersTable = memo(function OrdersTable({
  orders,
  onSelect,
  onUpdateStatus,
  onCancel,
  onRegisterViewButton,
  onRegisterStartButton,
  onRegisterCompleteButton,
  onRegisterCancelButton,
}: {
  orders: OrderSummary[]
  onSelect: (order: OrderSummary) => void
  onUpdateStatus?: (id: number, status: 'in_progress' | 'completed') => void
  onCancel: (id: number) => void
  onRegisterViewButton?: (id: number, el: HTMLButtonElement | null) => void
  onRegisterStartButton?: (id: number, el: HTMLButtonElement | null) => void
  onRegisterCompleteButton?: (id: number, el: HTMLButtonElement | null) => void
  onRegisterCancelButton?: (id: number, el: HTMLButtonElement | null) => void
}) {
  return (
    <Table caption="Orders" hideCaption stackOnMobile>
      <TableHeader>
        <TableRow>
          <TableHead>ID</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Created</TableHead>
          <TableHead>Total</TableHead>
          <TableHead>Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {orders.map((o) => (
          <OrderRow
            key={o.id}
            order={o}
            onSelect={onSelect}
            onUpdateStatus={onUpdateStatus}
            onCancel={onCancel}
            onRegisterViewButton={onRegisterViewButton}
            onRegisterStartButton={onRegisterStartButton}
            onRegisterCompleteButton={onRegisterCompleteButton}
            onRegisterCancelButton={onRegisterCancelButton}
          />
        ))}
        {orders.length === 0 && (
          <TableRow>
            <TableCell colSpan={5} className="p-4 text-center text-ink-muted">
              <div role="status" aria-live="polite">
                No orders found.
              </div>
            </TableCell>
          </TableRow>
        )}
      </TableBody>
    </Table>
  )
})

const OrdersFilters = memo(function OrdersFilters({
  statusFilter,
  dateFilter,
  pageSize,
  onStatusFilterChange,
  onDateFilterChange,
  onPageSizeChange,
  onClearFilters,
  clearButtonRef,
}: {
  statusFilter: string
  dateFilter: string
  pageSize: number
  onStatusFilterChange: (value: string) => void
  onDateFilterChange: (value: string) => void
  onPageSizeChange: (size: number) => void
  onClearFilters: () => void
  clearButtonRef?: RefObject<HTMLButtonElement>
}) {
  return (
    <div className="flex flex-wrap items-end gap-4">
      <Select
        id="orders-status-filter"
        label="Status Filter"
        wrapperClassName="flex flex-col gap-1"
        value={statusFilter}
        onChange={(e) => onStatusFilterChange(e.target.value)}
      >
        <option value="">All statuses</option>
        {ORDER_STATUS_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </Select>

      <Input
        id="orders-date-filter"
        label="Date Filter"
        wrapperClassName="flex flex-col gap-1"
        type="date"
        className="w-44"
        value={dateFilter}
        onChange={(e) =>
          onDateFilterChange((e.target as HTMLInputElement).value)
        }
      />

      <Select
        id="orders-page-size"
        label="Page Size"
        wrapperClassName="flex flex-col gap-1"
        value={pageSize}
        onChange={(e) => onPageSizeChange(Number(e.target.value))}
      >
        {PAGE_SIZE_OPTIONS.map((size) => (
          <option key={size} value={size}>
            {size} per page
          </option>
        ))}
      </Select>

      {(statusFilter || dateFilter) && (
        <Button ref={clearButtonRef} onClick={onClearFilters}>
          Clear Filters
        </Button>
      )}
    </div>
  )
})

export default function Orders() {
  const user = useAuth()
  const username = user?.sub ?? null
  const [orders, setOrders] = useState<OrderSummary[]>([])
  const [isOrdersLoading, setIsOrdersLoading] = useState<boolean>(true)
  const [ordersError, setOrdersError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [selectedOrderSnapshot, setSelectedOrderSnapshot] =
    useState<OrderSummary | null>(null)
  const [pendingCancelOrder, setPendingCancelOrder] =
    useState<OrderSummary | null>(null)
  const [isCancelling, setIsCancelling] = useState<boolean>(false)
  const [products, setProducts] = useState<Product[]>([])
  const [isProductsLoading, setIsProductsLoading] = useState<boolean>(true)
  const [isLoadingMoreProducts, setIsLoadingMoreProducts] =
    useState<boolean>(false)
  const [productsHasMore, setProductsHasMore] = useState<boolean>(false)
  const [productsError, setProductsError] = useState<string | null>(null)
  const [productSearchInput, setProductSearchInput] = useState<string>('')
  const [productSearchQuery, setProductSearchQuery] = useState<string>('')
  const [lastStockDelta, setLastStockDelta] = useState<StockDelta | null>(null)
  const [authoritativeCatalogIds, setAuthoritativeCatalogIds] =
    useState<Set<number> | null>(null)
  const productsRef = useRef<Product[]>(products)
  productsRef.current = products
  const productsNextCursorRef = useRef<string | null>(null)
  const productSearchQueryRef = useRef<string>(productSearchQuery)
  productSearchQueryRef.current = productSearchQuery

  const {
    page,
    currentCursor,
    hasMore,
    stateRef: ordersPaginationStateRef,
    applyHeaders: applyOrdersPaginationHeaders,
    clearPageMeta: clearOrdersPaginationMeta,
    setHasMore,
    clearNextCursor,
    reset: resetOrdersPagination,
    rewindPage: rewindOrdersPage,
    advancePage: advanceOrdersPage,
  } = useCursorPagination()
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE)
  const [statusFilter, setStatusFilter] = useState<string>('')
  const [dateFilter, setDateFilter] = useState<string>('')

  const { prepareFocusHandoff, handoffFocus } = useFocusHandoff()
  const ordersHeadingRef = useRef<HTMLHeadingElement>(null)
  const clearFiltersButtonRef = useRef<HTMLButtonElement>(null)
  const prevPageButtonRef = useRef<HTMLButtonElement>(null)
  const nextPageButtonRef = useRef<HTMLButtonElement>(null)
  const viewButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const startButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const completeButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const cancelButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const confirmCancelButtonRef = useRef<HTMLButtonElement>(null)
  const isCancellingRef = useRef(false)
  const isAdvancingPageRef = useRef(false)
  const paginationHandoffRef = useRef<FocusHandoffHandle | null>(null)
  const activeCancelHandoffIdsRef = useRef<Set<number>>(new Set())
  const activeUpdateHandoffIdsRef = useRef<Set<number>>(new Set())

  const registerViewButton = useCallback(
    (id: number, el: HTMLButtonElement | null) => {
      if (el) {
        viewButtonRefs.current.set(id, el)
      } else {
        viewButtonRefs.current.delete(id)
      }
    },
    []
  )

  const registerStartButton = useCallback(
    (id: number, el: HTMLButtonElement | null) => {
      if (el) {
        startButtonRefs.current.set(id, el)
      } else {
        startButtonRefs.current.delete(id)
      }
    },
    []
  )

  const registerCompleteButton = useCallback(
    (id: number, el: HTMLButtonElement | null) => {
      if (el) {
        completeButtonRefs.current.set(id, el)
      } else {
        completeButtonRefs.current.delete(id)
      }
    },
    []
  )

  const registerCancelButton = useCallback(
    (id: number, el: HTMLButtonElement | null) => {
      if (el) {
        cancelButtonRefs.current.set(id, el)
      } else {
        cancelButtonRefs.current.delete(id)
      }
    },
    []
  )

  const buildCancelFocusTargets = useCallback(
    (cancelledId: number, snapshot: OrderSummary[]) => {
      const cancelledIdx = snapshot.findIndex((o) => o.id === cancelledId)
      const nextNeighborId =
        cancelledIdx >= 0 ? snapshot[cancelledIdx + 1]?.id : undefined
      const prevNeighborId =
        cancelledIdx > 0 ? snapshot[cancelledIdx - 1]?.id : undefined

      return () => {
        const currentOrders = ordersRef.current
        const candidates: (HTMLElement | string | null | undefined)[] = [
          viewButtonRefs.current.get(cancelledId),
        ]
        if (nextNeighborId !== undefined) {
          candidates.push(viewButtonRefs.current.get(nextNeighborId))
        }
        if (cancelledIdx >= 0 && currentOrders.length > 0) {
          const adjacentOrder =
            currentOrders[Math.min(cancelledIdx, currentOrders.length - 1)]
          if (adjacentOrder) {
            candidates.push(viewButtonRefs.current.get(adjacentOrder.id))
          }
        }
        if (prevNeighborId !== undefined) {
          candidates.push(viewButtonRefs.current.get(prevNeighborId))
        }
        candidates.push(ordersHeadingRef.current, '#orders-heading')
        return candidates
      }
    },
    []
  )

  const ordersRequest = useLatestRequest()
  const productsRequest = useLatestRequest()
  const socketInstanceRef = useRef<Socket | null>(null)
  const echoSuppression = useLocalEchoSuppression()
  const createEcho = echoSuppression.queue('new_order')
  const updateEcho = echoSuppression.keyed<number>('order_updated')
  const cancelEcho = echoSuppression.keyed<number>('order_cancelled')
  const stockEcho = echoSuppression.queue('stock_update')

  const ordersRef = useRef(orders)
  ordersRef.current = orders
  const viewStateRef = useRef({
    page,
    pageSize,
    statusFilter,
    dateFilter,
    hasMore,
  })
  viewStateRef.current = {
    page,
    pageSize,
    statusFilter,
    dateFilter,
    hasMore,
  }

  const applyCreatedOrder = useCallback(
    (payload: unknown) => {
      const view = {
        ...viewStateRef.current,
        page: ordersPaginationStateRef.current.page,
        hasMore: ordersPaginationStateRef.current.hasMore,
      }
      const summary = toOrderSummary(payload)
      if (
        summary &&
        view.page === 1 &&
        (!view.statusFilter || summary.status === view.statusFilter) &&
        (!view.dateFilter ||
          summary.created_at.slice(0, 10) === view.dateFilter) &&
        ordersRef.current.length >= view.pageSize &&
        !ordersRef.current.some((o) => o.id === summary.id)
      ) {
        setHasMore(true)
        clearNextCursor()
      }
      setOrders((prev) => {
        const next = reconcileCreatedOrder(prev, payload, view)
        ordersRef.current = next
        return next
      })
    },
    [clearNextCursor, ordersPaginationStateRef, setHasMore]
  )

  const applyUpdatedOrder = useCallback(
    (payload: unknown) => {
      const view = {
        ...viewStateRef.current,
        page: ordersPaginationStateRef.current.page,
        hasMore: ordersPaginationStateRef.current.hasMore,
      }
      const updatedId = extractOrderId(payload)
      const record =
        payload && typeof payload === 'object'
          ? (payload as Record<string, unknown>)
          : null
      const nextStatus =
        typeof record?.status === 'string' && record.status
          ? record.status
          : null

      let remoteHandoff: FocusHandoffHandle | null = null
      if (
        updatedId !== null &&
        !activeUpdateHandoffIdsRef.current.has(updatedId)
      ) {
        const triggerEl =
          startButtonRefs.current.get(updatedId) ??
          completeButtonRefs.current.get(updatedId) ??
          cancelButtonRefs.current.get(updatedId)
        remoteHandoff = prepareFocusHandoff(
          triggerEl,
          buildCancelFocusTargets(updatedId, ordersRef.current)
        )
      }

      const prevOrders = ordersRef.current
      const nextOrders = reconcileUpdatedOrder(prevOrders, payload, view)
      if (
        view.page === 1 &&
        prevOrders.length >= view.pageSize &&
        updatedId !== null &&
        !prevOrders.some((o) => o.id === updatedId) &&
        nextOrders.some((o) => o.id === updatedId)
      ) {
        setHasMore(true)
        clearNextCursor()
      }

      setOrders((prev) => {
        const next = reconcileUpdatedOrder(prev, payload, view)
        ordersRef.current = next
        return next
      })
      if (updatedId !== null && nextStatus !== null) {
        setSelectedOrderSnapshot((prev) =>
          prev && prev.id === updatedId && prev.status !== nextStatus
            ? { ...prev, status: nextStatus }
            : prev
        )
      }

      remoteHandoff?.commit()
    },
    [
      buildCancelFocusTargets,
      clearNextCursor,
      ordersPaginationStateRef,
      prepareFocusHandoff,
      setHasMore,
    ]
  )

  const applyCancelledOrder = useCallback(
    (payload: unknown) => {
      const view = {
        ...viewStateRef.current,
        page: ordersPaginationStateRef.current.page,
        hasMore: ordersPaginationStateRef.current.hasMore,
      }
      const cancelledId = extractOrderId(payload)

      let remoteHandoff: FocusHandoffHandle | null = null
      if (
        cancelledId !== null &&
        !activeCancelHandoffIdsRef.current.has(cancelledId)
      ) {
        remoteHandoff = prepareFocusHandoff(
          cancelButtonRefs.current.get(cancelledId),
          buildCancelFocusTargets(cancelledId, ordersRef.current)
        )
      }

      const prevOrders = ordersRef.current
      const nextOrders = reconcileCancelledOrder(prevOrders, payload, view)
      if (
        view.page === 1 &&
        prevOrders.length >= view.pageSize &&
        cancelledId !== null &&
        !prevOrders.some((o) => o.id === cancelledId) &&
        nextOrders.some((o) => o.id === cancelledId)
      ) {
        setHasMore(true)
        clearNextCursor()
      }

      setOrders((prev) => {
        const next = reconcileCancelledOrder(prev, payload, view)
        ordersRef.current = next
        return next
      })
      if (cancelledId !== null) {
        const record =
          payload && typeof payload === 'object'
            ? (payload as Record<string, unknown>)
            : null
        const nextStatus =
          typeof record?.status === 'string' && record.status
            ? record.status
            : 'cancelled'
        setSelectedOrderSnapshot((prev) =>
          prev && prev.id === cancelledId && prev.status !== nextStatus
            ? { ...prev, status: nextStatus }
            : prev
        )
      }

      remoteHandoff?.commit()
    },
    [
      buildCancelFocusTargets,
      clearNextCursor,
      ordersPaginationStateRef,
      prepareFocusHandoff,
      setHasMore,
    ]
  )

  const applyStockDelta = useCallback((delta: StockDelta) => {
    setProductsError(null)
    setProducts((prev) => {
      const next = reconcileProductsDelta(prev, delta, { appendUnseen: false })
      productsRef.current = next
      return next
    })
    setLastStockDelta(delta)
  }, [])

  const fetchOrders = useCallback(
    (preserveError = false) => {
      const { signal, isCurrent, settle } = ordersRequest.begin()
      setIsOrdersLoading(true)
      if (!preserveError) {
        setOrdersError(null)
      }
      const params: Record<string, string | number> = {
        limit: pageSize,
      }
      if (currentCursor) params.cursor = currentCursor
      if (statusFilter) params.status = statusFilter
      if (dateFilter) params.date_filter = dateFilter

      return api
        .get('/orders/', { params, signal })
        .then((r) => {
          settle()
          if (!isCurrent()) return false
          if (!Array.isArray(r?.data)) {
            ordersRef.current = []
            setOrders([])
            clearOrdersPaginationMeta()
            setOrdersError('Invalid orders response from server')
            setIsOrdersLoading(false)
            if (paginationHandoffRef.current) {
              paginationHandoffRef.current.commit()
              paginationHandoffRef.current = null
            }
            return false
          }
          const data: OrderSummary[] = r.data
          ordersRef.current = data
          setOrders(data)
          setOrdersError(null)
          applyOrdersPaginationHeaders(r.headers, data.length, pageSize)
          setIsOrdersLoading(false)
          if (paginationHandoffRef.current) {
            paginationHandoffRef.current.commit()
            paginationHandoffRef.current = null
          }
          return true
        })
        .catch((err: unknown) => {
          settle()
          if (isCanceledRequest(err) || !isCurrent()) return false
          if (getApiErrorStatus(err) === 401) {
            setIsOrdersLoading(false)
            return false
          }
          const fallback = 'Failed to load orders'
          const detail = getApiErrorDetail(err, fallback)
          ordersRef.current = []
          setOrders([])
          clearOrdersPaginationMeta()
          setOrdersError(detail.trim() || fallback)
          setIsOrdersLoading(false)
          if (paginationHandoffRef.current) {
            paginationHandoffRef.current.commit()
            paginationHandoffRef.current = null
          }
          toast({
            title: 'Error',
            description: 'Failed to load orders',
            variant: 'destructive',
          })
          return false
        })
    },
    [
      applyOrdersPaginationHeaders,
      clearOrdersPaginationMeta,
      currentCursor,
      dateFilter,
      ordersRequest,
      pageSize,
      statusFilter,
    ]
  )

  const fetchOrdersRef = useRef(fetchOrders)
  fetchOrdersRef.current = fetchOrders

  const handleRetryOrders = useCallback(() => {
    fetchOrders(true)
  }, [fetchOrders])

  const loadProducts = useCallback(
    (options?: { append?: boolean; preserveError?: boolean }) => {
      const append = Boolean(options?.append)
      if (append && !productsNextCursorRef.current) {
        return Promise.resolve()
      }
      const { signal, isCurrent, settle } = productsRequest.begin()
      if (append) {
        setIsLoadingMoreProducts(true)
      } else {
        productsNextCursorRef.current = null
        setIsProductsLoading(true)
      }
      if (!options?.preserveError) {
        setProductsError(null)
      }
      const params: Record<string, string | number> = {
        limit: PRODUCTS_PAGE_SIZE,
      }
      if (append && productsNextCursorRef.current) {
        params.cursor = productsNextCursorRef.current
      }
      const query = productSearchQueryRef.current
      if (query) {
        params.q = query
      }
      return api
        .get('/inventory/', { params, signal })
        .then((r) => {
          settle()
          if (!isCurrent()) return
          if (!Array.isArray(r?.data)) {
            if (!append) {
              productsRef.current = []
              setProducts([])
            }
            productsNextCursorRef.current = null
            setProductsHasMore(false)
            setProductsError('Invalid products response from server')
            setIsProductsLoading(false)
            setIsLoadingMoreProducts(false)
            return
          }
          const loaded: Product[] = r.data
          const { hasMore: more, nextCursor: resolvedNextCursor } =
            parsePaginationHeaders(r.headers, loaded.length, PRODUCTS_PAGE_SIZE)
          productsNextCursorRef.current = resolvedNextCursor
          if (append) {
            setProducts((prev) => {
              const seenIds = new Set(prev.map((p) => p.id))
              const next = [
                ...prev,
                ...loaded.filter((p) => !seenIds.has(p.id)),
              ]
              productsRef.current = next
              return next
            })
          } else {
            productsRef.current = loaded
            setProducts(loaded)
          }
          setProductsHasMore(more)
          setAuthoritativeCatalogIds(
            !append && !query && !more ? new Set(loaded.map((p) => p.id)) : null
          )
          setProductsError(null)
          setIsProductsLoading(false)
          setIsLoadingMoreProducts(false)
        })
        .catch((err: unknown) => {
          settle()
          if (isCanceledRequest(err) || !isCurrent()) return
          if (getApiErrorStatus(err) === 401) {
            setIsProductsLoading(false)
            setIsLoadingMoreProducts(false)
            return
          }
          const fallback = 'Failed to load products'
          const detail = getApiErrorDetail(err, fallback)
          if (!append) {
            productsRef.current = []
            setProducts([])
            productsNextCursorRef.current = null
            setProductsHasMore(false)
          }
          setProductsError(detail.trim() || fallback)
          setIsProductsLoading(false)
          setIsLoadingMoreProducts(false)
        })
    },
    [productsRequest]
  )

  const handleRetryProducts = useCallback(() => {
    loadProducts({ preserveError: true })
  }, [loadProducts])

  const handleLoadMoreProducts = useCallback(() => {
    loadProducts({ append: true })
  }, [loadProducts])

  useEffect(() => {
    const trimmed = productSearchInput.trim()
    if (trimmed === productSearchQuery) return
    const timer = setTimeout(() => {
      setProductSearchQuery(trimmed)
    }, PRODUCT_SEARCH_DEBOUNCE_MS)
    unrefTimer(timer)
    return () => clearTimeout(timer)
  }, [productSearchInput, productSearchQuery])
  const loadProductsRef = useRef(loadProducts)
  loadProductsRef.current = loadProducts
  const applyCreatedOrderRef = useRef(applyCreatedOrder)
  applyCreatedOrderRef.current = applyCreatedOrder
  const applyUpdatedOrderRef = useRef(applyUpdatedOrder)
  applyUpdatedOrderRef.current = applyUpdatedOrder
  const applyCancelledOrderRef = useRef(applyCancelledOrder)
  applyCancelledOrderRef.current = applyCancelledOrder
  const applyStockDeltaRef = useRef(applyStockDelta)
  applyStockDeltaRef.current = applyStockDelta

  useEffect(() => {
    if (username) {
      fetchOrders()
    }
    return () => {
      ordersRequest.abort()
    }
  }, [username, fetchOrders, ordersRequest])

  useEffect(() => {
    if (username) {
      loadProducts({ append: false })
    }
    return () => {
      productsRequest.abort()
    }
  }, [username, productSearchQuery, loadProducts, productsRequest])

  useEffect(() => {
    const activeCancels = activeCancelHandoffIdsRef.current
    const activeUpdates = activeUpdateHandoffIdsRef.current
    return () => {
      paginationHandoffRef.current?.cancel()
      paginationHandoffRef.current = null
      activeCancels.clear()
      activeUpdates.clear()
    }
  }, [])

  const handleSocketReady = useCallback(
    (s: Socket) => {
      socketInstanceRef.current = s
      const handleNewOrder = (payload: unknown) => {
        applyCreatedOrderRef.current(payload)
        if (createEcho.consume()) {
          return
        }
        toast({ title: 'New Order' })
      }
      const handleOrderUpdated = (payload: unknown) => {
        applyUpdatedOrderRef.current(payload)
        const updatedId = extractOrderId(payload, { preferOrderId: true })
        if (updateEcho.consume(updatedId)) {
          return
        }
        toast({ title: 'Order updated' })
      }
      const handleOrderCancelled = (payload: unknown) => {
        applyCancelledOrderRef.current(payload)
        const cancelledId = extractOrderId(payload, { preferOrderId: true })
        if (cancelEcho.consume(cancelledId)) {
          return
        }
        toast({ title: 'Order cancelled' })
      }
      const handleStockUpdate = (payload?: unknown) => {
        const delta = parseStockDelta(payload)
        if (stockEcho.consume()) {
          if (delta) {
            applyStockDeltaRef.current(delta)
          }
          return
        }
        if (delta) {
          applyStockDeltaRef.current(delta)
          return
        }
        loadProductsRef.current()
      }

      s.on('new_order', handleNewOrder)
      s.on('order_updated', handleOrderUpdated)
      s.on('order_cancelled', handleOrderCancelled)
      s.on('stock_update', handleStockUpdate)

      return () => {
        detachSocketListener(s, 'new_order', handleNewOrder)
        detachSocketListener(s, 'order_updated', handleOrderUpdated)
        detachSocketListener(s, 'order_cancelled', handleOrderCancelled)
        detachSocketListener(s, 'stock_update', handleStockUpdate)
        if (socketInstanceRef.current === s) {
          socketInstanceRef.current = null
        }
      }
    },
    [cancelEcho, createEcho, stockEcho, updateEcho]
  )

  useSocket(handleSocketReady, Boolean(username), 'orders')
  const { status: socketStatus } = useSocketStatus()
  const prevSocketStatusRef = useRef<SocketConnectionStatus>(socketStatus)
  const hasConnectedOnceRef = useRef(socketStatus === 'connected')

  useEffect(() => {
    const prev = prevSocketStatusRef.current
    prevSocketStatusRef.current = socketStatus
    if (socketStatus === 'connected') {
      const wasDisconnected =
        hasConnectedOnceRef.current &&
        (prev === 'disconnected' || prev === 'reconnecting')
      hasConnectedOnceRef.current = true
      if (username && wasDisconnected) {
        fetchOrders()
        loadProducts()
      }
    }
  }, [socketStatus, username, fetchOrders, loadProducts])

  const handleRefreshLiveSync = useCallback(() => {
    fetchOrders()
    loadProducts()
  }, [fetchOrders, loadProducts])

  const submitOrder = useCallback(
    async ({
      status,
      items,
    }: {
      status: OrderStatus
      items: { product_id: number; quantity: number }[]
    }): Promise<boolean> => {
      const trackLocalEcho = shouldTrackLocalEcho(socketInstanceRef.current)
      const createEchoToken = trackLocalEcho ? createEcho.reserve() : null
      const stockEchoToken = trackLocalEcho ? stockEcho.reserve() : null

      try {
        const res = await api.post('/orders/', { status, items })
        applyCreatedOrderRef.current(res.data)
        const stockDelta = extractOrderStockDelta(res?.data)
        if (stockDelta) {
          applyStockDeltaRef.current(stockDelta)
        }

        createEcho.arm(createEchoToken)
        stockEcho.arm(stockEchoToken)

        return stockDelta !== null
      } catch (e) {
        createEcho.disarm(createEchoToken)
        stockEcho.disarm(stockEchoToken)
        throw e
      }
    },
    [createEcho, stockEcho]
  )

  const handleOrderCreated = useCallback(() => loadProductsRef.current(), [])

  const updateOrderStatus = useCallback(
    async (
      id: number,
      nextStatus: 'in_progress' | 'completed'
    ): Promise<OrderDetail | null> => {
      const triggerEl =
        nextStatus === 'in_progress'
          ? startButtonRefs.current.get(id)
          : completeButtonRefs.current.get(id)
      const handoff = prepareFocusHandoff(
        triggerEl,
        buildCancelFocusTargets(id, ordersRef.current)
      )
      activeUpdateHandoffIdsRef.current.add(id)
      const trackLocalEcho = shouldTrackLocalEcho(socketInstanceRef.current)
      if (trackLocalEcho) {
        updateEcho.reserve(id)
      }

      try {
        const res = await api.put(`/orders/${id}`, null, {
          params: { status: nextStatus },
        })
        const updatePayload =
          res?.data &&
          typeof res.data === 'object' &&
          ('id' in res.data || 'order_id' in res.data)
            ? res.data
            : { id, status: nextStatus }
        applyUpdatedOrderRef.current(updatePayload)
        activeUpdateHandoffIdsRef.current.delete(id)
        handoff.commit()
        toast({
          title:
            nextStatus === 'in_progress' ? 'Order started' : 'Order completed',
        })

        if (trackLocalEcho) {
          updateEcho.arm(id)
        }

        return (res?.data as OrderDetail) ?? null
      } catch (e: unknown) {
        activeUpdateHandoffIdsRef.current.delete(id)
        handoff.cancel()
        if (trackLocalEcho) {
          updateEcho.disarm(id)
        }
        toast({
          title: 'Error',
          description: getApiErrorDetail(e, 'Failed to update order status'),
          variant: 'destructive',
        })
        return null
      }
    },
    [buildCancelFocusTargets, prepareFocusHandoff, updateEcho]
  )

  const requestCancelOrder = useCallback((id: number) => {
    const target = ordersRef.current.find((o) => o.id === id)
    if (target) {
      setPendingCancelOrder(target)
    }
  }, [])

  const handleDismissCancelModal = useCallback(() => {
    if (!isCancellingRef.current) {
      setPendingCancelOrder(null)
    }
  }, [])

  const cancelOrder = useCallback(
    async (id: number) => {
      const handoff = prepareFocusHandoff(
        confirmCancelButtonRef.current ?? cancelButtonRefs.current.get(id),
        buildCancelFocusTargets(id, ordersRef.current)
      )
      activeCancelHandoffIdsRef.current.add(id)
      const trackLocalEcho = shouldTrackLocalEcho(socketInstanceRef.current)
      let stockEchoToken = null
      if (trackLocalEcho) {
        cancelEcho.reserve(id)
        stockEchoToken = stockEcho.reserve()
      }

      try {
        const res = await api.post(`/api/orders/${id}/cancel`)
        const cancelPayload =
          res?.data &&
          typeof res.data === 'object' &&
          ('id' in res.data || 'order_id' in res.data)
            ? res.data
            : { order_id: id, status: 'cancelled' }
        applyCancelledOrderRef.current(cancelPayload)
        activeCancelHandoffIdsRef.current.delete(id)
        setPendingCancelOrder(null)
        handoff.commit()
        toast({ title: 'Order cancelled' })

        if (trackLocalEcho) {
          cancelEcho.arm(id)
        }
        stockEcho.arm(stockEchoToken)

        const stockDelta = extractOrderStockDelta(res?.data)
        if (stockDelta) {
          applyStockDeltaRef.current(stockDelta)
        } else {
          await loadProductsRef.current()
        }
      } catch (e: unknown) {
        activeCancelHandoffIdsRef.current.delete(id)
        handoff.cancel()
        setPendingCancelOrder(null)
        if (trackLocalEcho) {
          cancelEcho.disarm(id)
        }
        stockEcho.disarm(stockEchoToken)
        toast({
          title: 'Error',
          description: getApiErrorDetail(e, 'Failed to cancel order'),
          variant: 'destructive',
        })
      }
    },
    [buildCancelFocusTargets, cancelEcho, prepareFocusHandoff, stockEcho]
  )

  const handleConfirmCancelOrder = useCallback(async () => {
    if (!pendingCancelOrder || isCancellingRef.current) return
    isCancellingRef.current = true
    setIsCancelling(true)
    try {
      await cancelOrder(pendingCancelOrder.id)
    } finally {
      isCancellingRef.current = false
      setIsCancelling(false)
    }
  }, [cancelOrder, pendingCancelOrder])

  const handleSelectOrder = useCallback((order: OrderSummary) => {
    setSelectedId(order.id)
    setSelectedOrderSnapshot(order)
  }, [])

  const handleCloseModal = useCallback(() => {
    setSelectedId(null)
    setSelectedOrderSnapshot(null)
  }, [])

  const handleStatusFilterChange = useCallback(
    (value: string) => {
      paginationHandoffRef.current?.cancel()
      paginationHandoffRef.current = null
      setStatusFilter(value)
      resetOrdersPagination()
    },
    [resetOrdersPagination]
  )

  const handleDateFilterChange = useCallback(
    (value: string) => {
      paginationHandoffRef.current?.cancel()
      paginationHandoffRef.current = null
      setDateFilter(value)
      resetOrdersPagination()
    },
    [resetOrdersPagination]
  )

  const handlePageSizeChange = useCallback(
    (size: number) => {
      paginationHandoffRef.current?.cancel()
      paginationHandoffRef.current = null
      setPageSize(size)
      resetOrdersPagination()
    },
    [resetOrdersPagination]
  )

  const handleClearFilters = useCallback(() => {
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = null
    handoffFocus(clearFiltersButtonRef, '#orders-status-filter')
    setStatusFilter('')
    setDateFilter('')
    resetOrdersPagination()
  }, [handoffFocus, resetOrdersPagination])

  const handlePrevPage = useCallback(() => {
    if (viewStateRef.current.page <= 1) return
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = prepareFocusHandoff(
      prevPageButtonRef,
      () => [nextPageButtonRef, ordersHeadingRef, '#orders-heading']
    )
    rewindOrdersPage()
  }, [prepareFocusHandoff, rewindOrdersPage])

  const handleNextPage = useCallback(async () => {
    if (!ordersPaginationStateRef.current.hasMore || isAdvancingPageRef.current)
      return
    let cursorToUse = ordersPaginationStateRef.current.nextCursor
    if (!cursorToUse) {
      isAdvancingPageRef.current = true
      let refreshed = false
      try {
        refreshed = await fetchOrdersRef.current()
        cursorToUse = ordersPaginationStateRef.current.nextCursor
      } finally {
        isAdvancingPageRef.current = false
      }
      if (
        !refreshed ||
        !ordersPaginationStateRef.current.hasMore ||
        !cursorToUse
      )
        return
    }
    const resolvedCursor = cursorToUse
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = prepareFocusHandoff(
      nextPageButtonRef,
      () => [prevPageButtonRef, ordersHeadingRef, '#orders-heading']
    )
    advanceOrdersPage(resolvedCursor)
  }, [advanceOrdersPage, ordersPaginationStateRef, prepareFocusHandoff])

  const selected = useMemo<OrderSummary | null>(() => {
    if (selectedId === null) return null
    const liveMatch = orders.find((o) => o.id === selectedId)
    return liveMatch ?? selectedOrderSnapshot
  }, [orders, selectedId, selectedOrderSnapshot])

  if (!user) return null

  return (
    <div className="flex flex-col gap-8">
      <h1
        id="orders-heading"
        ref={ordersHeadingRef}
        tabIndex={-1}
        className="text-2xl font-bold"
      >
        Orders
      </h1>

      <LiveSyncBanner onRefresh={handleRefreshLiveSync} />

      {/* Create New Order */}
      <OrderCreator
        products={products}
        isProductsLoading={isProductsLoading}
        productsError={productsError}
        onRetryProducts={handleRetryProducts}
        productSearch={productSearchInput}
        onProductSearchChange={setProductSearchInput}
        productsHasMore={productsHasMore}
        isLoadingMoreProducts={isLoadingMoreProducts}
        onLoadMoreProducts={handleLoadMoreProducts}
        lastStockDelta={lastStockDelta}
        authoritativeCatalogIds={authoritativeCatalogIds}
        onOrderCreated={handleOrderCreated}
        onSubmitOrder={submitOrder}
      />

      {/* Orders table & pagination */}
      <section className="flex flex-col gap-4">
        <OrdersFilters
          statusFilter={statusFilter}
          dateFilter={dateFilter}
          pageSize={pageSize}
          onStatusFilterChange={handleStatusFilterChange}
          onDateFilterChange={handleDateFilterChange}
          onPageSizeChange={handlePageSizeChange}
          onClearFilters={handleClearFilters}
          clearButtonRef={clearFiltersButtonRef}
        />

        {isOrdersLoading && !ordersError && (
          <div
            role="status"
            aria-live="polite"
            className="text-sm text-ink-muted"
          >
            Loading orders...
          </div>
        )}

        {ordersError && (
          <FormErrorBanner
            message={ordersError}
            onRetry={handleRetryOrders}
            isRetrying={isOrdersLoading}
          />
        )}

        {!ordersError && (!isOrdersLoading || orders.length > 0) && (
          <OrdersTable
            orders={orders}
            onSelect={handleSelectOrder}
            onUpdateStatus={updateOrderStatus}
            onCancel={requestCancelOrder}
            onRegisterViewButton={registerViewButton}
            onRegisterStartButton={registerStartButton}
            onRegisterCompleteButton={registerCompleteButton}
            onRegisterCancelButton={registerCancelButton}
          />
        )}

        <PaginationControls
          page={page}
          itemCount={orders.length}
          singularLabel="order"
          pluralLabel="orders"
          hasMore={hasMore}
          onPrevPage={handlePrevPage}
          onNextPage={handleNextPage}
          prevButtonRef={prevPageButtonRef}
          nextButtonRef={nextPageButtonRef}
          announceStatus
        />
      </section>

      {selected && (
        <OrderDetailModal
          order={selected}
          onClose={handleCloseModal}
          onUpdateStatus={updateOrderStatus}
          onCancel={cancelOrder}
          fallbackFocusTarget={buildCancelFocusTargets(selected.id, orders)}
        />
      )}

      {pendingCancelOrder && (
        <ConfirmDialog
          open={Boolean(pendingCancelOrder)}
          title={`Cancel order #${pendingCancelOrder.id}?`}
          description={`Order #${pendingCancelOrder.id} will be marked as cancelled and its items will be restocked to inventory.`}
          confirmLabel="Cancel Order"
          cancelLabel="Keep Order"
          confirmVariant="destructive"
          isPending={isCancelling}
          confirmButtonRef={confirmCancelButtonRef}
          onConfirm={handleConfirmCancelOrder}
          onCancel={handleDismissCancelModal}
        />
      )}
    </div>
  )
}
