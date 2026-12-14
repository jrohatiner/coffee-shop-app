'use client'
import { useManagerGuard } from '../hooks/useManagerGuard'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import api from '../lib/api'
import { formatOrderDate } from '../lib/dateFormat'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import OrderStatusBadge from '../components/ui/OrderStatusBadge'
import {
  type DashboardSummary,
  getApiErrorDetail,
  getApiErrorStatus,
} from '../types/api'

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

export default function Dashboard() {
  const user = useManagerGuard()
  const requestSeqRef = useRef(0)
  const isMountedRef = useRef(true)
  const username = user ? (user.sub ?? null) : null
  const [summary, setSummary] = useState<DashboardSummary | null>(null)
  const [isLoading, setIsLoading] = useState<boolean>(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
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

  const loadSummary = useCallback((preserveError = false) => {
    const seq = ++requestSeqRef.current
    setIsLoading(true)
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
          setSummary(null)
          setError('Invalid dashboard summary response from server')
          setIsLoading(false)
          return
        }
        setSummary(raw as unknown as DashboardSummary)
        setError(null)
        setIsLoading(false)
      })
      .catch((err: unknown) => {
        if (!isMountedRef.current || seq !== requestSeqRef.current) return
        if (getApiErrorStatus(err) === 401) {
          setIsLoading(false)
          return
        }
        const fallback = 'Failed to load dashboard summary'
        const detail = getApiErrorDetail(err, fallback)
        setSummary(null)
        setError(detail.trim() || fallback)
        setIsLoading(false)
      })
  }, [])

  const handleRetry = useCallback(() => {
    loadSummary(true)
  }, [loadSummary])

  useEffect(() => {
    if (!username) return
    loadSummary(false)
  }, [username, loadSummary])

  if (!user) return null

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-bold">Dashboard</h1>
      {isLoading && !error && (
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
          isRetrying={isLoading}
        />
      )}
      {!isLoading && !error && summary && (
        <>
          <div className="p-4 border rounded break-words">
            <h2 className="font-semibold">Total Sales</h2>
            <div className="text-2xl">
              ${summary.totalSales?.toFixed?.(2) ?? 0}
            </div>
          </div>
          <div className="p-4 border rounded break-words">
            <h2 className="font-semibold">Recent Orders</h2>
            <ul className="list-disc ml-5 space-y-1">
              {recentOrders.map(({ order: o, formattedCreatedAt }) => (
                <li key={o.id} className="break-words">
                  #{o.id} — <OrderStatusBadge status={o.status} /> —{' '}
                  {formattedCreatedAt}
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </div>
  )
}
