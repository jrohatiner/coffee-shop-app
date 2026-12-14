'use client'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Socket } from 'socket.io-client'
import { useAuth } from '../hooks/useAuth'
import {
  detachSocketListener,
  SocketConnectionStatus,
  useSocket,
  useSocketStatus,
} from '../hooks/useSocket'
import api from '../lib/api'
import { formatOrderDate } from '../lib/dateFormat'
import { formatCurrency, OrderDetail, OrderSummary } from '../lib/orderState'
import LiveSyncBanner from '../components/LiveSyncBanner'
import OrderDetailModal from '../components/OrderDetailModal'
import Button from '../components/ui/Button'
import FormErrorBanner from '../components/ui/FormErrorBanner'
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

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

const getStatusBadgeClasses = (status: string): string => {
  switch (status) {
    case 'pending':
      return 'bg-blue-50 text-blue-800 border-blue-200'
    case 'in_progress':
      return 'bg-amber-50 text-amber-900 border-amber-200'
    case 'completed':
      return 'bg-emerald-50 text-emerald-900 border-emerald-200'
    case 'cancelled':
      return 'bg-red-50 text-red-900 border-red-200'
    default:
      return 'bg-surface-hover text-ink-secondary border-gray-200'
  }
}

type LoadSummaryOptions = {
  preserveError?: boolean
  preserveData?: boolean
  showManualRefreshState?: boolean
}

export default function Dashboard() {
  const user = useAuth()
  const router = useRouter()
  const routerRef = useRef(router)
  routerRef.current = router
  const hasRedirectedRef = useRef(false)
  const requestSeqRef = useRef(0)
  const isMountedRef = useRef(true)
  const socketReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )
  const isNonManager = user?.is_manager === false
  const username = user && !isNonManager ? (user.sub ?? null) : null
  const [summary, setSummary] = useState<DashboardSummary | null>(null)
  const [isLoading, setIsLoading] = useState<boolean>(true)
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedOrderId, setSelectedOrderId] = useState<number | null>(null)
  const [selectedOrderSnapshot, setSelectedOrderSnapshot] =
    useState<OrderSummary | null>(null)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      if (socketReloadTimerRef.current !== null) {
        clearTimeout(socketReloadTimerRef.current)
        socketReloadTimerRef.current = null
      }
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

  useEffect(() => {
    if (!isNonManager) {
      hasRedirectedRef.current = false
      return
    }
    if (!hasRedirectedRef.current) {
      hasRedirectedRef.current = true
      routerRef.current?.push('/orders')
    }
  }, [isNonManager])

  const loadSummary = useCallback((options: LoadSummaryOptions = {}) => {
    const {
      preserveError = false,
      preserveData = false,
      showManualRefreshState = false,
    } = options
    const seq = ++requestSeqRef.current
    if (showManualRefreshState) {
      setIsRefreshing(true)
    } else if (!preserveData) {
      setIsLoading(true)
    }
    if (!preserveError) {
      setError(null)
    }

    return api
      .get<DashboardSummary>('/dashboard/summary')
      .then((r) => {
        if (!isMountedRef.current || seq !== requestSeqRef.current) return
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
        if (!isMountedRef.current || seq !== requestSeqRef.current) return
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
  }, [])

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

  const handleSocketReady = useCallback((s: Socket) => {
    const handleOrderEvent = () => {
      scheduleSummaryReloadRef.current()
    }
    s.on('new_order', handleOrderEvent)
    s.on('order_updated', handleOrderEvent)
    s.on('order_cancelled', handleOrderEvent)
    return () => {
      detachSocketListener(s, 'new_order', handleOrderEvent)
      detachSocketListener(s, 'order_updated', handleOrderEvent)
      detachSocketListener(s, 'order_cancelled', handleOrderEvent)
    }
  }, [])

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
    void loadSummary({
      preserveError: true,
      preserveData: summary !== null,
      showManualRefreshState: summary !== null,
    })
  }, [loadSummary, summary])

  const handleRefresh = useCallback(() => {
    void loadSummary({
      preserveData: summary !== null,
      showManualRefreshState: true,
    })
  }, [loadSummary, summary])

  const handleLiveSyncRefresh = useCallback(() => {
    return loadSummary({ preserveData: summary !== null })
  }, [loadSummary, summary])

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
      try {
        const res = await api.put<OrderDetail>(`/orders/${id}`, { status })
        const updated = res?.data ?? null
        setSelectedOrderSnapshot((prev) =>
          prev && prev.id === id ? { ...prev, status } : prev
        )
        toast({ title: 'Order updated' })
        await loadSummary({ preserveData: true })
        return updated
      } catch (err: unknown) {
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
    [loadSummary]
  )

  const handleCancelOrder = useCallback(
    async (id: number): Promise<void> => {
      try {
        await api.post(`/orders/${id}/cancel`)
        setSelectedOrderSnapshot((prev) =>
          prev && prev.id === id ? { ...prev, status: 'cancelled' } : prev
        )
        toast({ title: 'Order cancelled' })
        await loadSummary({ preserveData: true })
      } catch (err: unknown) {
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
    [loadSummary]
  )

  useEffect(() => {
    if (!username) return
    void loadSummary()
  }, [username, loadSummary])

  if (!user || isNonManager) return null

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-ink-primary">Dashboard</h1>
        <Button
          type="button"
          onClick={handleRefresh}
          isLoading={isRefreshing}
          loadingText="Refreshing..."
        >
          Refresh
        </Button>
      </div>
      <LiveSyncBanner onRefresh={handleLiveSyncRefresh} />
      {isLoading && !error && !summary && (
        <div role="status" aria-live="polite" className="text-sm text-gray-700">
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
                className="text-sm font-medium text-blue-700 hover:underline rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
              >
                View all orders
              </Link>
            </div>
            {recentOrders.length === 0 ? (
              <div
                role="status"
                aria-live="polite"
                className="p-6 text-center text-sm text-gray-700 flex flex-col items-center gap-2"
              >
                <p>No recent orders yet.</p>
                <Link
                  href="/orders"
                  className="font-medium text-blue-700 hover:underline rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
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
                        <span
                          className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border ${getStatusBadgeClasses(o.status)}`}
                        >
                          {o.status}
                        </span>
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
