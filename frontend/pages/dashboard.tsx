'use client'
import Link from 'next/link'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Socket } from 'socket.io-client'
import { isCanceledRequest, useLatestRequest } from '../hooks/useLatestRequest'
import {
  shouldTrackLocalEcho,
  useLocalEchoSuppression,
} from '../hooks/useLocalEchoSuppression'
import { useManagerGuard } from '../hooks/useManagerGuard'
import {
  detachSocketListener,
  SocketConnectionStatus,
  useSocket,
  useSocketStatus,
} from '../hooks/useSocket'
import api from '../lib/api'
import { formatOrderDate } from '../lib/dateFormat'
import {
  formatCurrency,
  OrderDetail,
  OrderSummary,
  reconcileCancelledOrder,
  reconcileCreatedOrder,
  reconcileUpdatedOrder,
  toOrderSummary,
} from '../lib/orderState'
import LiveSyncBanner from '../components/LiveSyncBanner'
import OrderDetailModal from '../components/OrderDetailModal'
import Button from '../components/ui/Button'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import OrderStatusBadge from '../components/ui/OrderStatusBadge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableRowHeader,
} from '../components/ui/Table'
import { toast } from '../components/ui/use-toast'
import {
  type DashboardSummary,
  getApiErrorDetail,
  getApiErrorStatus,
  unrefTimer,
} from '../types/api'

const SOCKET_RELOAD_DEBOUNCE_MS = 250
const DASHBOARD_RECENT_ORDERS_LIMIT = 10
const MAX_RECONCILED_ORDER_IDS = 200

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

const roundCurrency = (amount: number): number => {
  const safe = Number.isFinite(amount) ? Math.max(0, amount) : 0
  return Math.round(safe * 100) / 100
}

const extractOrderId = (record: Record<string, unknown>): number | null => {
  if (typeof record.id === 'number' && Number.isFinite(record.id)) {
    return record.id
  }
  if (typeof record.order_id === 'number' && Number.isFinite(record.order_id)) {
    return record.order_id
  }
  return null
}

const extractFiniteTotalPrice = (
  record: Record<string, unknown>
): number | undefined =>
  typeof record.total_price === 'number' && Number.isFinite(record.total_price)
    ? record.total_price
    : undefined

const recordBoundedOrderId = (
  cache: Set<number>,
  id: number,
  maxSize: number = MAX_RECONCILED_ORDER_IDS
): void => {
  if (cache.has(id)) {
    return
  }
  if (cache.size >= maxSize) {
    const oldest = cache.values().next().value
    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
  cache.add(id)
}

type LoadSummaryOptions = {
  preserveError?: boolean
  preserveData?: boolean
  showManualRefreshState?: boolean
}

type CancelReconcileOptions = {
  fallbackTotalPrice?: number
  allowExistingTotalPriceFallback?: boolean
}

export default function Dashboard() {
  const user = useManagerGuard()
  const summaryRequest = useLatestRequest()
  const echoSuppression = useLocalEchoSuppression()
  const updateEcho = useMemo(
    () => echoSuppression.keyed<number>('order_updated'),
    [echoSuppression]
  )
  const cancelEcho = useMemo(
    () => echoSuppression.keyed<number>('order_cancelled'),
    [echoSuppression]
  )
  const isMountedRef = useRef(true)
  const socketInstanceRef = useRef<Socket | null>(null)
  const socketReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )
  const reconciledCreatedIdsRef = useRef<Set<number>>(new Set())
  const reconciledCancelledIdsRef = useRef<Set<number>>(new Set())
  const username = user ? (user.sub ?? null) : null
  const [summary, setSummary] = useState<DashboardSummary | null>(null)
  const [isLoading, setIsLoading] = useState<boolean>(true)
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedOrderId, setSelectedOrderId] = useState<number | null>(null)
  const [selectedOrderSnapshot, setSelectedOrderSnapshot] =
    useState<OrderSummary | null>(null)

  const summaryRef = useRef<DashboardSummary | null>(summary)
  summaryRef.current = summary
  const selectedOrderSnapshotRef = useRef<OrderSummary | null>(
    selectedOrderSnapshot
  )
  selectedOrderSnapshotRef.current = selectedOrderSnapshot

  useEffect(() => {
    isMountedRef.current = true
    const createdIds = reconciledCreatedIdsRef.current
    const cancelledIds = reconciledCancelledIdsRef.current
    return () => {
      isMountedRef.current = false
      if (socketReloadTimerRef.current !== null) {
        clearTimeout(socketReloadTimerRef.current)
        socketReloadTimerRef.current = null
      }
      createdIds.clear()
      cancelledIds.clear()
    }
  }, [])

  const recentOrders = useMemo(
    () =>
      (Array.isArray(summary?.recentOrders) ? summary.recentOrders : []).map(
        (o) => ({
          order: o,
          formattedCreatedAt: formatOrderDate(o.created_at),
        })
      ),
    [summary?.recentOrders]
  )

  const selectedOrder = useMemo<OrderSummary | null>(() => {
    if (selectedOrderId === null) return null
    const liveMatch = (summary?.recentOrders ?? []).find(
      (o) => o.id === selectedOrderId
    )
    return liveMatch ?? selectedOrderSnapshot
  }, [selectedOrderId, summary?.recentOrders, selectedOrderSnapshot])

  const loadSummary = useCallback(
    (options: LoadSummaryOptions = {}) => {
      const {
        preserveError = false,
        preserveData = false,
        showManualRefreshState = false,
      } = options
      const { signal, isCurrent, settle } = summaryRequest.begin()
      if (showManualRefreshState) {
        setIsRefreshing(true)
      } else if (!preserveData) {
        setIsLoading(true)
      }
      if (!preserveError) {
        setError(null)
      }

      return api
        .get<DashboardSummary>('/dashboard/summary', { signal })
        .then((r) => {
          settle()
          if (!isMountedRef.current || !isCurrent()) return
          const raw: unknown = r?.data
          if (
            !isPlainObject(raw) ||
            (raw.recentOrders !== undefined &&
              raw.recentOrders !== null &&
              !Array.isArray(raw.recentOrders))
          ) {
            if (!preserveData) {
              setSummary(null)
            }
            setError('Invalid dashboard summary response from server')
            setIsLoading(false)
            setIsRefreshing(false)
            return
          }
          setSummary(raw as unknown as DashboardSummary)
          setError(null)
          setIsLoading(false)
          setIsRefreshing(false)
        })
        .catch((err: unknown) => {
          settle()
          if (!isMountedRef.current || isCanceledRequest(err) || !isCurrent()) {
            return
          }
          if (getApiErrorStatus(err) === 401) {
            setIsLoading(false)
            setIsRefreshing(false)
            return
          }
          const fallback = 'Failed to load dashboard summary'
          const detail = getApiErrorDetail(err, fallback)
          if (!preserveData) {
            setSummary(null)
          }
          setError(detail.trim() || fallback)
          setIsLoading(false)
          setIsRefreshing(false)
        })
    },
    [summaryRequest]
  )

  const scheduleSummaryReload = useCallback(() => {
    if (socketReloadTimerRef.current !== null) {
      clearTimeout(socketReloadTimerRef.current)
    }
    const timer = setTimeout(() => {
      socketReloadTimerRef.current = null
      if (!isMountedRef.current) return
      void loadSummary({ preserveData: true })
    }, SOCKET_RELOAD_DEBOUNCE_MS)
    unrefTimer(timer)
    socketReloadTimerRef.current = timer
  }, [loadSummary])

  const scheduleSummaryReloadRef = useRef(scheduleSummaryReload)
  scheduleSummaryReloadRef.current = scheduleSummaryReload

  const applyCreatedOrder = useCallback((payload: unknown): boolean => {
    const orderSummary = toOrderSummary(payload)
    if (!orderSummary || orderSummary.total_price === undefined) {
      return false
    }
    const currentSummary = summaryRef.current
    if (!currentSummary) {
      return true
    }
    const currentRecentOrders = Array.isArray(currentSummary.recentOrders)
      ? currentSummary.recentOrders
      : []
    const alreadyCounted =
      reconciledCreatedIdsRef.current.has(orderSummary.id) ||
      currentRecentOrders.some((o) => o.id === orderSummary.id)
    recordBoundedOrderId(reconciledCreatedIdsRef.current, orderSummary.id)
    if (orderSummary.status === 'cancelled') {
      recordBoundedOrderId(reconciledCancelledIdsRef.current, orderSummary.id)
    }
    const shouldAddToTotal =
      !alreadyCounted && orderSummary.status !== 'cancelled'
    const orderTotalPrice = orderSummary.total_price

    setSummary((prev) => {
      if (!prev) return prev
      const prevOrders = Array.isArray(prev.recentOrders)
        ? prev.recentOrders
        : []
      const nextRecentOrders = reconcileCreatedOrder(prevOrders, orderSummary, {
        pageSize: DASHBOARD_RECENT_ORDERS_LIMIT,
      })
      const nextTotalSales = shouldAddToTotal
        ? roundCurrency(prev.totalSales + orderTotalPrice)
        : prev.totalSales
      if (
        nextRecentOrders === prevOrders &&
        nextTotalSales === prev.totalSales
      ) {
        return prev
      }
      return {
        ...prev,
        totalSales: nextTotalSales,
        recentOrders: nextRecentOrders,
      }
    })
    return true
  }, [])

  const applyUpdatedOrder = useCallback((payload: unknown): boolean => {
    if (!isPlainObject(payload)) {
      return false
    }
    const updatedId = extractOrderId(payload)
    const nextStatus =
      typeof payload.status === 'string' && payload.status
        ? payload.status
        : null
    if (updatedId === null || nextStatus === null) {
      return false
    }
    if (!summaryRef.current) {
      return true
    }

    setSummary((prev) => {
      if (!prev) return prev
      const prevOrders = Array.isArray(prev.recentOrders)
        ? prev.recentOrders
        : []
      const nextRecentOrders = reconcileUpdatedOrder(prevOrders, payload, {
        pageSize: DASHBOARD_RECENT_ORDERS_LIMIT,
      })
      if (nextRecentOrders === prevOrders) {
        return prev
      }
      return {
        ...prev,
        recentOrders: nextRecentOrders,
      }
    })
    setSelectedOrderSnapshot((prev) =>
      prev && prev.id === updatedId ? { ...prev, status: nextStatus } : prev
    )
    return true
  }, [])

  const applyCancelledOrder = useCallback(
    (payload: unknown, options: CancelReconcileOptions = {}): boolean => {
      if (!isPlainObject(payload)) {
        return false
      }
      const cancelledId = extractOrderId(payload)
      if (cancelledId === null) {
        return false
      }
      const currentSummary = summaryRef.current
      const currentRecentOrders = Array.isArray(currentSummary?.recentOrders)
        ? currentSummary.recentOrders
        : []
      const existingOrder = currentRecentOrders.find(
        (o) => o.id === cancelledId
      )
      const payloadTotalPrice = extractFiniteTotalPrice(payload)
      const resolvedTotalPrice =
        payloadTotalPrice !== undefined
          ? payloadTotalPrice
          : options.allowExistingTotalPriceFallback
            ? (existingOrder?.total_price ?? options.fallbackTotalPrice)
            : undefined

      if (resolvedTotalPrice === undefined) {
        return false
      }
      if (!currentSummary) {
        return true
      }

      const alreadyCancelled =
        reconciledCancelledIdsRef.current.has(cancelledId) ||
        existingOrder?.status === 'cancelled'
      recordBoundedOrderId(reconciledCancelledIdsRef.current, cancelledId)
      const shouldSubtract = !alreadyCancelled

      setSummary((prev) => {
        if (!prev) return prev
        const prevOrders = Array.isArray(prev.recentOrders)
          ? prev.recentOrders
          : []
        const nextRecentOrders = reconcileCancelledOrder(prevOrders, payload, {
          pageSize: DASHBOARD_RECENT_ORDERS_LIMIT,
        })
        const nextTotalSales = shouldSubtract
          ? roundCurrency(prev.totalSales - resolvedTotalPrice)
          : prev.totalSales
        if (
          nextRecentOrders === prevOrders &&
          nextTotalSales === prev.totalSales
        ) {
          return prev
        }
        return {
          ...prev,
          totalSales: nextTotalSales,
          recentOrders: nextRecentOrders,
        }
      })
      setSelectedOrderSnapshot((prev) =>
        prev && prev.id === cancelledId
          ? { ...prev, status: 'cancelled' }
          : prev
      )
      return true
    },
    []
  )

  const applyCreatedOrderRef = useRef(applyCreatedOrder)
  applyCreatedOrderRef.current = applyCreatedOrder
  const applyUpdatedOrderRef = useRef(applyUpdatedOrder)
  applyUpdatedOrderRef.current = applyUpdatedOrder
  const applyCancelledOrderRef = useRef(applyCancelledOrder)
  applyCancelledOrderRef.current = applyCancelledOrder

  const handleSocketReady = useCallback(
    (s: Socket) => {
      socketInstanceRef.current = s

      const handleNewOrder = (payload: unknown) => {
        if (!applyCreatedOrderRef.current(payload)) {
          scheduleSummaryReloadRef.current()
        }
      }

      const handleOrderUpdated = (payload: unknown) => {
        const updatedId = isPlainObject(payload)
          ? extractOrderId(payload)
          : null
        if (updateEcho.consume(updatedId)) {
          return
        }
        if (!applyUpdatedOrderRef.current(payload)) {
          scheduleSummaryReloadRef.current()
        }
      }

      const handleOrderCancelled = (payload: unknown) => {
        const cancelledId = isPlainObject(payload)
          ? extractOrderId(payload)
          : null
        if (cancelEcho.consume(cancelledId)) {
          return
        }
        if (!applyCancelledOrderRef.current(payload)) {
          scheduleSummaryReloadRef.current()
        }
      }

      s.on('new_order', handleNewOrder)
      s.on('order_updated', handleOrderUpdated)
      s.on('order_cancelled', handleOrderCancelled)
      return () => {
        detachSocketListener(s, 'new_order', handleNewOrder)
        detachSocketListener(s, 'order_updated', handleOrderUpdated)
        detachSocketListener(s, 'order_cancelled', handleOrderCancelled)
        if (socketInstanceRef.current === s) {
          socketInstanceRef.current = null
        }
      }
    },
    [cancelEcho, updateEcho]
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
        void loadSummary({ preserveData: true })
      }
    }
  }, [socketStatus, username, loadSummary])

  const handleRetry = useCallback(() => {
    const hasSummary = summaryRef.current !== null
    void loadSummary({
      preserveError: true,
      preserveData: hasSummary,
      showManualRefreshState: hasSummary,
    })
  }, [loadSummary])

  const handleRefresh = useCallback(() => {
    const hasSummary = summaryRef.current !== null
    void loadSummary({
      preserveData: hasSummary,
      showManualRefreshState: true,
    })
  }, [loadSummary])

  const handleLiveSyncRefresh = useCallback(() => {
    return loadSummary({ preserveData: summaryRef.current !== null })
  }, [loadSummary])

  const handleSelectOrder = useCallback((order: OrderSummary) => {
    setSelectedOrderId(order.id)
    setSelectedOrderSnapshot(order)
  }, [])

  const handleCloseModal = useCallback(() => {
    setSelectedOrderId(null)
    setSelectedOrderSnapshot(null)
  }, [])

  const handleUpdateOrderStatus = useCallback(
    async (
      id: number,
      status: 'in_progress' | 'completed'
    ): Promise<OrderDetail | null> => {
      const trackLocalEcho = shouldTrackLocalEcho(socketInstanceRef.current)
      if (trackLocalEcho) {
        updateEcho.reserve(id)
      }
      try {
        const res = await api.put<OrderDetail>(`/orders/${id}`, null, {
          params: { status },
        })
        const updated = res?.data ?? null
        const updatePayload =
          isPlainObject(updated) && extractOrderId(updated) !== null
            ? updated
            : { id, status }
        applyUpdatedOrderRef.current(updatePayload)
        if (trackLocalEcho) {
          updateEcho.arm(id)
        }
        toast({ title: 'Order updated' })
        return updated
      } catch (err: unknown) {
        if (trackLocalEcho) {
          updateEcho.disarm(id)
        }
        if (getApiErrorStatus(err) === 401) {
          return null
        }
        toast({
          title: 'Error',
          description: getApiErrorDetail(err, 'Failed to update order status'),
          variant: 'destructive',
        })
        return null
      }
    },
    [updateEcho]
  )

  const handleCancelOrder = useCallback(
    async (id: number): Promise<void> => {
      const trackLocalEcho = shouldTrackLocalEcho(socketInstanceRef.current)
      if (trackLocalEcho) {
        cancelEcho.reserve(id)
      }
      try {
        const res = await api.post<OrderDetail>(`/orders/${id}/cancel`)
        const cancelled = res?.data ?? null
        const cancelPayload =
          isPlainObject(cancelled) && extractOrderId(cancelled) !== null
            ? cancelled
            : { id, status: 'cancelled' }
        const reconciled = applyCancelledOrderRef.current(cancelPayload, {
          fallbackTotalPrice:
            selectedOrderSnapshotRef.current?.id === id
              ? selectedOrderSnapshotRef.current.total_price
              : undefined,
          allowExistingTotalPriceFallback: true,
        })
        if (!reconciled) {
          setSelectedOrderSnapshot((prev) =>
            prev && prev.id === id ? { ...prev, status: 'cancelled' } : prev
          )
          scheduleSummaryReloadRef.current()
        }
        if (trackLocalEcho) {
          cancelEcho.arm(id)
        }
        toast({ title: 'Order cancelled' })
      } catch (err: unknown) {
        if (trackLocalEcho) {
          cancelEcho.disarm(id)
        }
        if (getApiErrorStatus(err) === 401) {
          return
        }
        toast({
          title: 'Error',
          description: getApiErrorDetail(err, 'Failed to cancel order'),
          variant: 'destructive',
        })
      }
    },
    [cancelEcho]
  )

  useEffect(() => {
    if (!username) {
      summaryRequest.abort()
      return
    }
    void loadSummary()
    return () => {
      summaryRequest.abort()
    }
  }, [username, loadSummary, summaryRequest])

  if (!user) return null

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-ink-primary">Dashboard</h1>
        <Button
          type="button"
          variant="primary"
          onClick={handleRefresh}
          isLoading={isRefreshing}
          loadingText="Refreshing..."
        >
          Refresh
        </Button>
      </div>
      <LiveSyncBanner onRefresh={handleLiveSyncRefresh} />
      {isLoading && !error && !summary && (
        <div
          role="status"
          aria-live="polite"
          className="text-sm text-ink-muted"
        >
          Loading dashboard summary...
        </div>
      )}
      {error && (
        <FormErrorBanner
          message={error}
          onRetry={handleRetry}
          isRetrying={isLoading || isRefreshing}
        />
      )}
      {summary && (
        <>
          <section className="p-6 border rounded-lg bg-surface-card break-words">
            <h2 className="text-sm font-semibold text-ink-secondary mb-2">
              Total Sales
            </h2>
            <p className="text-3xl font-bold text-ink-primary tabular-nums">
              {formatCurrency(summary.totalSales)}
            </p>
          </section>
          <section className="border rounded-lg bg-surface-card overflow-hidden">
            <div className="px-4 sm:px-6 py-4 border-b flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-lg font-semibold text-ink-primary">
                Recent Orders
              </h2>
              <Link
                href="/orders"
                className="text-sm font-medium text-accent-solid hover:underline rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
              >
                View all orders
              </Link>
            </div>
            {recentOrders.length === 0 ? (
              <div
                role="status"
                aria-live="polite"
                className="p-6 text-center text-sm text-ink-muted flex flex-col items-center gap-2"
              >
                <p>No recent orders yet.</p>
                <Link
                  href="/orders"
                  className="font-medium text-accent-solid hover:underline rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                >
                  Go to Orders
                </Link>
              </div>
            ) : (
              <Table
                caption="Recent Orders"
                hideCaption
                stackOnMobile
                className="border-0 text-left border-collapse"
              >
                <TableHeader className="bg-surface-page border-b">
                  <TableRow>
                    <TableHead className="px-4 sm:px-6 py-3 text-xs font-semibold text-ink-secondary">
                      ID
                    </TableHead>
                    <TableHead className="px-4 sm:px-6 py-3 text-xs font-semibold text-ink-secondary">
                      Status
                    </TableHead>
                    <TableHead className="px-4 sm:px-6 py-3 text-xs font-semibold text-ink-secondary">
                      Created
                    </TableHead>
                    <TableHead className="px-4 sm:px-6 py-3 text-xs font-semibold text-ink-secondary">
                      Total
                    </TableHead>
                    <TableHead className="px-4 sm:px-6 py-3 text-xs font-semibold text-ink-secondary sm:text-right">
                      Actions
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="divide-y">
                  {recentOrders.map(({ order: o, formattedCreatedAt }) => (
                    <TableRow
                      key={o.id}
                      className="hover:bg-surface-hover/60 transition-colors"
                    >
                      <TableRowHeader
                        mobileLabel="ID"
                        className="px-4 sm:px-6 py-3.5 font-semibold text-ink-primary tabular-nums"
                      >
                        #{o.id}
                      </TableRowHeader>
                      <TableCell
                        mobileLabel="Status"
                        className="px-4 sm:px-6 py-3.5"
                      >
                        <OrderStatusBadge status={o.status} />
                      </TableCell>
                      <TableCell
                        mobileLabel="Created"
                        className="px-4 sm:px-6 py-3.5 text-sm text-ink-secondary"
                      >
                        {formattedCreatedAt}
                      </TableCell>
                      <TableCell
                        mobileLabel="Total"
                        className="px-4 sm:px-6 py-3.5 text-sm font-medium text-ink-primary tabular-nums"
                      >
                        {formatCurrency(o.total_price)}
                      </TableCell>
                      <TableCell
                        mobileLabel="Actions"
                        className="px-4 sm:px-6 py-3.5 sm:text-right"
                      >
                        <Button
                          type="button"
                          contextLabel={`order #${o.id}`}
                          className="px-3 py-1.5 text-xs"
                          onClick={() => handleSelectOrder(o)}
                        >
                          View
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </section>
        </>
      )}
      {selectedOrder && (
        <OrderDetailModal
          order={selectedOrder}
          onClose={handleCloseModal}
          onUpdateStatus={handleUpdateOrderStatus}
          onCancel={handleCancelOrder}
        />
      )}
    </div>
  )
}
