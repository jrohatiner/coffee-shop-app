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
import OrderDetailModal from '../components/OrderDetailModal'
import { useSocket } from '../hooks/useSocket'
import Input from '../components/ui/Input'
import Select from '../components/ui/Select'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import PaginationControls from '../components/ui/PaginationControls'
import type { Socket } from 'socket.io-client'
import {
  extractOrderStockDelta,
  OrderSummary,
  parseStockDelta,
  ProductItem,
  reconcileCancelledOrder,
  reconcileCreatedOrder,
  reconcileProductsDelta,
  StockDelta,
  toOrderSummary,
} from '../lib/orderState'
import {
  getApiErrorDetail,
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
const LOCAL_SOCKET_ECHO_TTL_MS = 1500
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

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border rounded p-2">
      <div className="flex flex-col min-w-0 break-words">
        <span id={headingId} className="font-medium break-words">
          {product.name}
        </span>
        <span className="text-sm text-gray-600 break-words">
          ${product.price.toFixed(2)} · stock {product.stock}
        </span>
      </div>
      <Input
        id={qtyInputId}
        label="Qty"
        labelId={qtyLabelId}
        wrapperClassName="flex items-center gap-2 shrink-0"
        labelClassName="inline text-sm font-normal"
        aria-labelledby={`${headingId} ${qtyLabelId}`}
        type="number"
        min={0}
        value={quantity}
        onChange={(e) =>
          onChangeQty(
            product.id,
            parseInt((e.target as HTMLInputElement).value || '0', 10)
          )
        }
        className="w-20"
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

const OrderStatusField = memo(function OrderStatusField({
  status,
  onStatusChange,
}: {
  status: OrderStatus
  onStatusChange: (nextStatus: OrderStatus) => void
}) {
  return (
    <Select
      id="order-status"
      label="Order Status"
      labelClassName="text-base font-medium text-ink-primary"
      value={status}
      onChange={(e) => onStatusChange(e.target.value as OrderStatus)}
    >
      <option value="pending">pending</option>
      <option value="in_progress">in_progress</option>
      <option value="completed">completed</option>
      <option value="cancelled">cancelled</option>
    </Select>
  )
})

const CartSummary = memo(function CartSummary({
  cart,
  productById,
}: {
  cart: Record<number, number>
  productById: Map<number, Product>
}) {
  const entries = Object.entries(cart)
  return (
    <div className="border rounded p-3">
      <div className="font-medium mb-2">Cart</div>
      <ul className="flex flex-col gap-1">
        {entries.map(([pid, qty]) => {
          const p = productById.get(Number(pid))
          if (!p) return null
          return (
            <li key={pid} className="flex flex-wrap justify-between gap-2">
              <span className="min-w-0 break-words">{p.name}</span>
              <span>× {qty}</span>
            </li>
          )
        })}
        {entries.length === 0 && (
          <li className="text-gray-600 text-sm">No items added</li>
        )}
      </ul>
    </div>
  )
})

export const OrderCreator = memo(function OrderCreator({
  products,
  isProductsLoading = false,
  productsError = null,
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
  const [status, setStatus] = useState<OrderStatus>('pending')
  const [orderError, setOrderError] = useState<string | null>(null)

  const cartRef = useRef(cart)
  cartRef.current = cart
  const statusRef = useRef(status)
  statusRef.current = status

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

  const setQty = useCallback((pid: number, qty: number) => {
    const normalizedQty = Number.isNaN(qty) ? 0 : qty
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

  const handleStatusChange = useCallback((nextStatus: OrderStatus) => {
    setStatus(nextStatus)
  }, [])

  const createOrder = useCallback(async () => {
    setOrderError(null)
    const currentCart = cartRef.current
    const currentStatus = statusRef.current
    const items = Object.entries(currentCart).map(([product_id, quantity]) => ({
      product_id: Number(product_id),
      quantity: Number(quantity),
    }))
    if (items.length === 0) {
      setOrderError(
        'Add at least one item with a quantity greater than 0 before creating an order.'
      )
      toast({ title: 'Add at least one item', variant: 'destructive' })
      return
    }
    try {
      let reconciledInPlace = false
      if (onSubmitOrder) {
        reconciledInPlace =
          (await onSubmitOrder({ status: currentStatus, items })) === true
      } else {
        await api.post('/orders/', { status: currentStatus, items })
      }
      setOrderError(null)
      toast({ title: 'Order created' })
      setCart({})
      setCartProducts({})
      setStatus('pending')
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
  }, [onOrderCreated, onSubmitOrder])

  return (
    <section className="border rounded p-4 flex flex-col gap-3 max-w-3xl">
      <h2 className="font-semibold text-lg">Create New Order</h2>
      <div className="grid md:grid-cols-2 gap-4">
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
          {isProductsLoading && (
            <div
              role="status"
              aria-live="polite"
              className="text-sm text-gray-700"
            >
              Loading products...
            </div>
          )}
          {!isProductsLoading && productsError && (
            <FormErrorBanner message={productsError} />
          )}
          {!isProductsLoading && !productsError && products.length === 0 && (
            <div
              role="status"
              aria-live="polite"
              className="text-sm text-gray-700"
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
              {isLoadingMoreProducts ? 'Loading more...' : 'Load more products'}
            </Button>
          )}
        </div>

        <div className="flex flex-col gap-3">
          <OrderStatusField
            status={status}
            onStatusChange={handleStatusChange}
          />

          <CartSummary cart={cart} productById={productById} />

          <FormErrorBanner id="orders-form-error" message={orderError} />
          <Button
            variant="primary"
            className="self-start"
            onClick={createOrder}
          >
            Create Order
          </Button>
        </div>
      </div>
    </section>
  )
})

export const OrderRow = memo(function OrderRow({
  order,
  formattedCreatedAt,
  onSelect,
  onCancel,
  onRegisterViewButton,
  onRegisterCancelButton,
}: {
  order: OrderSummary
  formattedCreatedAt?: string
  onSelect: (order: OrderSummary) => void
  onCancel: (id: number) => void
  onRegisterViewButton?: (id: number, el: HTMLButtonElement | null) => void
  onRegisterCancelButton?: (id: number, el: HTMLButtonElement | null) => void
}) {
  const contextLabel = `order #${order.id}`
  const displayDate = formattedCreatedAt ?? formatOrderDate(order.created_at)
  const setViewButtonRef = useCallback(
    (el: HTMLButtonElement | null) => {
      onRegisterViewButton?.(order.id, el)
    },
    [onRegisterViewButton, order.id]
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
      <TableCell mobileLabel="Status">{order.status}</TableCell>
      <TableCell mobileLabel="Created">{displayDate}</TableCell>
      <TableCell mobileLabel="Actions">
        <div className="flex flex-wrap gap-2">
          <Button
            ref={setViewButtonRef}
            contextLabel={contextLabel}
            onClick={() => onSelect(order)}
          >
            View
          </Button>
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
  onCancel,
  onRegisterViewButton,
  onRegisterCancelButton,
}: {
  orders: OrderSummary[]
  onSelect: (order: OrderSummary) => void
  onCancel: (id: number) => void
  onRegisterViewButton?: (id: number, el: HTMLButtonElement | null) => void
  onRegisterCancelButton?: (id: number, el: HTMLButtonElement | null) => void
}) {
  const orderRows = useMemo(
    () =>
      orders.map((order) => ({
        order,
        formattedCreatedAt: formatOrderDate(order.created_at),
      })),
    [orders]
  )

  return (
    <div className="relative overflow-x-auto">
      <Table caption="Orders" hideCaption stackOnMobile>
        <TableHeader>
          <TableRow>
            <TableHead>ID</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Created</TableHead>
            <TableHead>Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {orderRows.map(({ order: o, formattedCreatedAt }) => (
            <OrderRow
              key={o.id}
              order={o}
              formattedCreatedAt={formattedCreatedAt}
              onSelect={onSelect}
              onCancel={onCancel}
              onRegisterViewButton={onRegisterViewButton}
              onRegisterCancelButton={onRegisterCancelButton}
            />
          ))}
          {orders.length === 0 && (
            <TableRow>
              <TableCell colSpan={4} className="p-4 text-center text-gray-700">
                <div role="status" aria-live="polite">
                  No orders found.
                </div>
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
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
        <option value="pending">pending</option>
        <option value="in_progress">in_progress</option>
        <option value="completed">completed</option>
        <option value="cancelled">cancelled</option>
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

const OrdersPagination = memo(function OrdersPagination({
  page,
  ordersCount,
  hasMore,
  onPrevPage,
  onNextPage,
  prevButtonRef,
  nextButtonRef,
}: {
  page: number
  ordersCount: number
  hasMore: boolean
  onPrevPage: () => void
  onNextPage: () => void
  prevButtonRef?: RefObject<HTMLButtonElement>
  nextButtonRef?: RefObject<HTMLButtonElement>
}) {
  return (
    <PaginationControls
      page={page}
      itemCount={ordersCount}
      singularLabel="order"
      pluralLabel="orders"
      hasMore={hasMore}
      onPrevPage={onPrevPage}
      onNextPage={onNextPage}
      prevButtonRef={prevButtonRef}
      nextButtonRef={nextButtonRef}
      announceStatus
    />
  )
})

export default function Orders() {
  const user = useAuth()
  const username = user?.sub ?? null
  const [orders, setOrders] = useState<OrderSummary[]>([])
  const [isOrdersLoading, setIsOrdersLoading] = useState<boolean>(true)
  const [ordersError, setOrdersError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<number | null>(null)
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
  const productSearchQueryRef = useRef<string>(productSearchQuery)
  productSearchQueryRef.current = productSearchQuery

  const [page, setPage] = useState<number>(1)
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE)
  const [statusFilter, setStatusFilter] = useState<string>('')
  const [dateFilter, setDateFilter] = useState<string>('')
  const [hasMore, setHasMore] = useState<boolean>(false)

  const { prepareFocusHandoff, handoffFocus } = useFocusHandoff()
  const ordersHeadingRef = useRef<HTMLHeadingElement>(null)
  const clearFiltersButtonRef = useRef<HTMLButtonElement>(null)
  const prevPageButtonRef = useRef<HTMLButtonElement>(null)
  const nextPageButtonRef = useRef<HTMLButtonElement>(null)
  const viewButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const cancelButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const confirmCancelButtonRef = useRef<HTMLButtonElement>(null)
  const isCancellingRef = useRef(false)
  const paginationHandoffRef = useRef<FocusHandoffHandle | null>(null)
  const activeCancelHandoffIdsRef = useRef<Set<number>>(new Set())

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

  const requestSeqRef = useRef(0)
  const productsSeqRef = useRef(0)
  const socketInstanceRef = useRef<Socket | null>(null)
  const pendingLocalCreatesRef = useRef<ReturnType<typeof setTimeout>[]>([])
  const pendingLocalCancelsRef = useRef<
    Map<number, ReturnType<typeof setTimeout> | null>
  >(new Map())
  const pendingLocalStockRef = useRef<ReturnType<typeof setTimeout>[]>([])

  const ordersRef = useRef(orders)
  ordersRef.current = orders
  const viewStateRef = useRef({
    page,
    pageSize,
    statusFilter,
    dateFilter,
    hasMore,
  })
  viewStateRef.current = { page, pageSize, statusFilter, dateFilter, hasMore }

  const applyCreatedOrder = useCallback((payload: unknown) => {
    const view = viewStateRef.current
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
    }
    setOrders((prev) => {
      const next = reconcileCreatedOrder(prev, payload, view)
      ordersRef.current = next
      return next
    })
  }, [])

  const applyCancelledOrder = useCallback(
    (payload: unknown) => {
      const view = viewStateRef.current
      const record =
        payload && typeof payload === 'object'
          ? (payload as Record<string, unknown>)
          : null
      const cancelledId =
        typeof record?.id === 'number'
          ? record.id
          : typeof record?.order_id === 'number'
            ? record.order_id
            : null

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

      setOrders((prev) => {
        const next = reconcileCancelledOrder(prev, payload, view)
        ordersRef.current = next
        return next
      })

      remoteHandoff?.commit()
    },
    [buildCancelFocusTargets, prepareFocusHandoff]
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

  const fetchOrders = useCallback(() => {
    const seq = ++requestSeqRef.current
    setIsOrdersLoading(true)
    setOrdersError(null)
    const params: Record<string, string | number> = {
      limit: pageSize,
      offset: (page - 1) * pageSize,
    }
    if (statusFilter) params.status = statusFilter
    if (dateFilter) params.date_filter = dateFilter

    return api
      .get('/orders/', { params })
      .then((r) => {
        if (seq !== requestSeqRef.current) return
        if (!Array.isArray(r?.data)) {
          ordersRef.current = []
          setOrders([])
          setHasMore(false)
          setOrdersError('Invalid orders response from server')
          setIsOrdersLoading(false)
          if (paginationHandoffRef.current) {
            paginationHandoffRef.current.commit()
            paginationHandoffRef.current = null
          }
          return
        }
        const data: OrderSummary[] = r.data
        ordersRef.current = data
        setOrders(data)
        setOrdersError(null)
        const headerHasMore = r.headers?.['x-has-more']
        const more =
          headerHasMore !== undefined
            ? String(headerHasMore).toLowerCase() === 'true'
            : data.length === pageSize
        setHasMore(more)
        setIsOrdersLoading(false)
        if (paginationHandoffRef.current) {
          paginationHandoffRef.current.commit()
          paginationHandoffRef.current = null
        }
      })
      .catch((err: unknown) => {
        if (seq !== requestSeqRef.current) return
        const fallback = 'Failed to load orders'
        const detail = getApiErrorDetail(err, fallback)
        ordersRef.current = []
        setOrders([])
        setHasMore(false)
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
      })
  }, [page, pageSize, statusFilter, dateFilter])

  const loadProducts = useCallback((options?: { append?: boolean }) => {
    const append = Boolean(options?.append)
    const seq = ++productsSeqRef.current
    if (append) {
      setIsLoadingMoreProducts(true)
    } else {
      setIsProductsLoading(true)
    }
    setProductsError(null)
    const params: Record<string, string | number> = {
      limit: PRODUCTS_PAGE_SIZE,
      offset: append ? productsRef.current.length : 0,
    }
    const query = productSearchQueryRef.current
    if (query) {
      params.q = query
    }
    return api
      .get('/inventory/', { params })
      .then((r) => {
        if (seq !== productsSeqRef.current) return
        if (!Array.isArray(r?.data)) {
          if (!append) {
            productsRef.current = []
            setProducts([])
          }
          setProductsHasMore(false)
          setProductsError('Invalid products response from server')
          setIsProductsLoading(false)
          setIsLoadingMoreProducts(false)
          return
        }
        const loaded: Product[] = r.data
        const headerHasMore = r.headers?.['x-has-more']
        const more =
          headerHasMore !== undefined
            ? String(headerHasMore).toLowerCase() === 'true'
            : loaded.length === PRODUCTS_PAGE_SIZE
        if (append) {
          setProducts((prev) => {
            const seenIds = new Set(prev.map((p) => p.id))
            const next = [...prev, ...loaded.filter((p) => !seenIds.has(p.id))]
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
        if (seq !== productsSeqRef.current) return
        const fallback = 'Failed to load products'
        const detail = getApiErrorDetail(err, fallback)
        if (!append) {
          productsRef.current = []
          setProducts([])
          setProductsHasMore(false)
        }
        setProductsError(detail.trim() || fallback)
        setIsProductsLoading(false)
        setIsLoadingMoreProducts(false)
      })
  }, [])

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
  const applyCancelledOrderRef = useRef(applyCancelledOrder)
  applyCancelledOrderRef.current = applyCancelledOrder
  const applyStockDeltaRef = useRef(applyStockDelta)
  applyStockDeltaRef.current = applyStockDelta

  useEffect(() => {
    if (username) {
      fetchOrders()
    }
  }, [username, fetchOrders])

  useEffect(() => {
    if (username) {
      loadProducts({ append: false })
    }
  }, [username, productSearchQuery, loadProducts])

  useEffect(() => {
    const pendingCancels = pendingLocalCancelsRef.current
    const activeCancels = activeCancelHandoffIdsRef.current
    return () => {
      paginationHandoffRef.current?.cancel()
      paginationHandoffRef.current = null
      activeCancels.clear()
      pendingLocalCreatesRef.current.forEach((t) => clearTimeout(t))
      pendingLocalCreatesRef.current = []
      pendingCancels.forEach((t) => {
        if (t) clearTimeout(t)
      })
      pendingCancels.clear()
      pendingLocalStockRef.current.forEach((t) => clearTimeout(t))
      pendingLocalStockRef.current = []
    }
  }, [])

  const handleSocketReady = useCallback((s: Socket) => {
    socketInstanceRef.current = s
    const handleNewOrder = (payload: unknown) => {
      applyCreatedOrderRef.current(payload)
      if (pendingLocalCreatesRef.current.length > 0) {
        const timer = pendingLocalCreatesRef.current.shift()
        if (timer) clearTimeout(timer)
        return
      }
      toast({ title: 'New Order' })
    }
    const handleOrderCancelled = (payload: unknown) => {
      applyCancelledOrderRef.current(payload)
      const record =
        payload && typeof payload === 'object'
          ? (payload as Record<string, unknown>)
          : null
      const cancelledId =
        typeof record?.order_id === 'number'
          ? record.order_id
          : typeof record?.id === 'number'
            ? record.id
            : undefined
      if (
        cancelledId != null &&
        pendingLocalCancelsRef.current.has(cancelledId)
      ) {
        const timer = pendingLocalCancelsRef.current.get(cancelledId)
        if (timer) clearTimeout(timer)
        pendingLocalCancelsRef.current.delete(cancelledId)
        return
      }
      if (cancelledId == null && pendingLocalCancelsRef.current.size > 0) {
        const firstEntry = pendingLocalCancelsRef.current.entries().next().value
        if (firstEntry) {
          const [id, timer] = firstEntry
          if (timer) clearTimeout(timer)
          pendingLocalCancelsRef.current.delete(id)
          return
        }
      }
      toast({ title: 'Order cancelled' })
    }
    const handleStockUpdate = (payload?: unknown) => {
      const delta = parseStockDelta(payload)
      if (pendingLocalStockRef.current.length > 0) {
        const timer = pendingLocalStockRef.current.shift()
        if (timer) clearTimeout(timer)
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
    s.on('order_cancelled', handleOrderCancelled)
    s.on('stock_update', handleStockUpdate)

    return () => {
      if (typeof s.off === 'function') {
        s.off('new_order', handleNewOrder)
        s.off('order_cancelled', handleOrderCancelled)
        s.off('stock_update', handleStockUpdate)
      } else if (
        typeof (s as unknown as { removeListener?: unknown }).removeListener ===
        'function'
      ) {
        const emitter = s as unknown as {
          removeListener: (ev: string, fn: (...args: unknown[]) => void) => void
        }
        emitter.removeListener('new_order', handleNewOrder)
        emitter.removeListener('order_cancelled', handleOrderCancelled)
        emitter.removeListener('stock_update', handleStockUpdate)
      }
      if (socketInstanceRef.current === s) {
        socketInstanceRef.current = null
      }
    }
  }, [])

  useSocket(handleSocketReady, Boolean(username), 'orders')

  const submitOrder = useCallback(
    async ({
      status,
      items,
    }: {
      status: OrderStatus
      items: { product_id: number; quantity: number }[]
    }): Promise<boolean> => {
      const trackLocalEcho = !(
        socketInstanceRef.current?.connected && socketInstanceRef.current?.id
      )
      let createEchoToken: ReturnType<typeof setTimeout> | null = null
      let stockEchoToken: ReturnType<typeof setTimeout> | null = null
      if (trackLocalEcho) {
        createEchoToken = setTimeout(() => {}, LOCAL_SOCKET_ECHO_TTL_MS)
        clearTimeout(createEchoToken)
        pendingLocalCreatesRef.current.push(createEchoToken)

        stockEchoToken = setTimeout(() => {}, LOCAL_SOCKET_ECHO_TTL_MS)
        clearTimeout(stockEchoToken)
        pendingLocalStockRef.current.push(stockEchoToken)
      }

      try {
        const res = await api.post('/orders/', { status, items })
        applyCreatedOrderRef.current(res.data)
        const stockDelta = extractOrderStockDelta(res?.data)
        if (stockDelta) {
          applyStockDeltaRef.current(stockDelta)
        }

        if (createEchoToken !== null) {
          const createIdx =
            pendingLocalCreatesRef.current.indexOf(createEchoToken)
          if (createIdx !== -1) {
            const expiry = setTimeout(() => {
              const idx = pendingLocalCreatesRef.current.indexOf(expiry)
              if (idx !== -1) pendingLocalCreatesRef.current.splice(idx, 1)
            }, LOCAL_SOCKET_ECHO_TTL_MS)
            unrefTimer(expiry)
            pendingLocalCreatesRef.current[createIdx] = expiry
          }
        }

        if (stockEchoToken !== null) {
          const stockIdx = pendingLocalStockRef.current.indexOf(stockEchoToken)
          if (stockIdx !== -1) {
            const expiry = setTimeout(() => {
              const idx = pendingLocalStockRef.current.indexOf(expiry)
              if (idx !== -1) pendingLocalStockRef.current.splice(idx, 1)
            }, LOCAL_SOCKET_ECHO_TTL_MS)
            unrefTimer(expiry)
            pendingLocalStockRef.current[stockIdx] = expiry
          }
        }

        return stockDelta !== null
      } catch (e) {
        if (createEchoToken !== null) {
          const createIdx =
            pendingLocalCreatesRef.current.indexOf(createEchoToken)
          if (createIdx !== -1)
            pendingLocalCreatesRef.current.splice(createIdx, 1)
        }
        if (stockEchoToken !== null) {
          const stockIdx = pendingLocalStockRef.current.indexOf(stockEchoToken)
          if (stockIdx !== -1) pendingLocalStockRef.current.splice(stockIdx, 1)
        }
        throw e
      }
    },
    []
  )

  const handleOrderCreated = useCallback(() => loadProductsRef.current(), [])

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
      const trackLocalEcho = !(
        socketInstanceRef.current?.connected && socketInstanceRef.current?.id
      )
      let stockEchoToken: ReturnType<typeof setTimeout> | null = null
      if (trackLocalEcho) {
        pendingLocalCancelsRef.current.set(id, null)
        stockEchoToken = setTimeout(() => {}, LOCAL_SOCKET_ECHO_TTL_MS)
        clearTimeout(stockEchoToken)
        pendingLocalStockRef.current.push(stockEchoToken)
      }

      try {
        const res = await api.post(`/orders/${id}/cancel`)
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

        if (trackLocalEcho && pendingLocalCancelsRef.current.has(id)) {
          const expiry = setTimeout(() => {
            pendingLocalCancelsRef.current.delete(id)
          }, LOCAL_SOCKET_ECHO_TTL_MS)
          unrefTimer(expiry)
          pendingLocalCancelsRef.current.set(id, expiry)
        }

        if (stockEchoToken !== null) {
          const stockIdx = pendingLocalStockRef.current.indexOf(stockEchoToken)
          if (stockIdx !== -1) {
            const expiry = setTimeout(() => {
              const idx = pendingLocalStockRef.current.indexOf(expiry)
              if (idx !== -1) pendingLocalStockRef.current.splice(idx, 1)
            }, LOCAL_SOCKET_ECHO_TTL_MS)
            unrefTimer(expiry)
            pendingLocalStockRef.current[stockIdx] = expiry
          }
        }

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
          const existing = pendingLocalCancelsRef.current.get(id)
          if (existing) clearTimeout(existing)
          pendingLocalCancelsRef.current.delete(id)
        }
        if (stockEchoToken !== null) {
          const stockIdx = pendingLocalStockRef.current.indexOf(stockEchoToken)
          if (stockIdx !== -1) pendingLocalStockRef.current.splice(stockIdx, 1)
        }
        toast({
          title: 'Error',
          description: getApiErrorDetail(e, 'Failed to cancel order'),
          variant: 'destructive',
        })
      }
    },
    [buildCancelFocusTargets, prepareFocusHandoff]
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
  }, [])

  const handleCloseModal = useCallback(() => {
    setSelectedId(null)
  }, [])

  const handleStatusFilterChange = useCallback((value: string) => {
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = null
    setStatusFilter(value)
    setPage(1)
  }, [])

  const handleDateFilterChange = useCallback((value: string) => {
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = null
    setDateFilter(value)
    setPage(1)
  }, [])

  const handlePageSizeChange = useCallback((size: number) => {
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = null
    setPageSize(size)
    setPage(1)
  }, [])

  const handleClearFilters = useCallback(() => {
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = null
    handoffFocus(clearFiltersButtonRef, '#orders-status-filter')
    setStatusFilter('')
    setDateFilter('')
    setPage(1)
  }, [handoffFocus])

  const handlePrevPage = useCallback(() => {
    if (viewStateRef.current.page <= 1) return
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = prepareFocusHandoff(
      prevPageButtonRef,
      () => [nextPageButtonRef, ordersHeadingRef, '#orders-heading']
    )
    setPage((p) => Math.max(1, p - 1))
  }, [prepareFocusHandoff])

  const handleNextPage = useCallback(() => {
    if (!viewStateRef.current.hasMore) return
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = prepareFocusHandoff(
      nextPageButtonRef,
      () => [prevPageButtonRef, ordersHeadingRef, '#orders-heading']
    )
    setPage((p) => p + 1)
  }, [prepareFocusHandoff])

  const selected = useMemo(
    () =>
      selectedId !== null
        ? (orders.find((o) => o.id === selectedId) ?? null)
        : null,
    [orders, selectedId]
  )

  if (!user) return null

  return (
    <div className="flex flex-col gap-8">
      <h1
        id="orders-heading"
        ref={ordersHeadingRef}
        tabIndex={-1}
        className="text-2xl font-bold mb-4"
      >
        Orders
      </h1>

      {/* Create New Order */}
      <OrderCreator
        products={products}
        isProductsLoading={isProductsLoading}
        productsError={productsError}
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

        {isOrdersLoading && (
          <div
            role="status"
            aria-live="polite"
            className="text-sm text-gray-700"
          >
            Loading orders...
          </div>
        )}

        {!isOrdersLoading && ordersError && (
          <FormErrorBanner message={ordersError} />
        )}

        {!ordersError && (!isOrdersLoading || orders.length > 0) && (
          <OrdersTable
            orders={orders}
            onSelect={handleSelectOrder}
            onCancel={requestCancelOrder}
            onRegisterViewButton={registerViewButton}
            onRegisterCancelButton={registerCancelButton}
          />
        )}

        <OrdersPagination
          page={page}
          ordersCount={orders.length}
          hasMore={hasMore}
          onPrevPage={handlePrevPage}
          onNextPage={handleNextPage}
          prevButtonRef={prevPageButtonRef}
          nextButtonRef={nextPageButtonRef}
        />
      </section>

      {selected && (
        <OrderDetailModal order={selected} onClose={handleCloseModal} />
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
