'use client'
import { useRouter } from 'next/router'
import { useAuth } from '../hooks/useAuth'
import { useEffect, useMemo, useRef, useState } from 'react'
import api from '../lib/api'
import { formatOrderDate } from '../lib/dateFormat'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import { type DashboardSummary, getApiErrorDetail } from '../types/api'

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

export default function Dashboard() {
  const user = useAuth()
  const router = useRouter()
  const routerRef = useRef(router)
  routerRef.current = router
  const hasRedirectedRef = useRef(false)
  const isNonManager = user?.is_manager === false
  const username = user && !isNonManager ? (user.sub ?? null) : null
  const [summary, setSummary] = useState<DashboardSummary | null>(null)
  const [isLoading, setIsLoading] = useState<boolean>(true)
  const [error, setError] = useState<string | null>(null)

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

  useEffect(() => {
    if (!username) {
      console.log('[DASHBOARD] Waiting for username, user:', user)
      return
    }
    let active = true
    setIsLoading(true)
    setError(null)
    console.log('[DASHBOARD] Fetching dashboard summary for user:', username)

    api
      .get<DashboardSummary>('/api/dashboard/summary')
      .then((r) => {
        console.log('[DASHBOARD] Summary response:', r.status, r.data)
        if (!active) return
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
        console.error('[DASHBOARD] Error fetching summary:', err)
        if (axios.isAxiosError(err)) {
          console.error('[DASHBOARD] Response status:', err.response?.status)
          console.error('[DASHBOARD] Response data:', err.response?.data)
          console.error('[DASHBOARD] Request URL:', err.config?.url)
          console.error('[DASHBOARD] Request headers:', err.config?.headers)
        }
        if (!active) return
        const fallback = 'Failed to load dashboard summary'
        const detail = getApiErrorDetail(err, fallback)
        setSummary(null)
        setError(detail.trim() || fallback)
        setIsLoading(false)
      })

    return () => {
      active = false
    }
  }, [username])

  if (!user || isNonManager) return null

  return (
    <div className="p-6 space-y-6">
      <h1 className="text-2xl font-bold">Dashboard</h1>
      {isLoading && (
        <div role="status" aria-live="polite" className="text-sm text-gray-700">
          Loading dashboard summary...
        </div>
      )}
      {!isLoading && error && <FormErrorBanner message={error} />}
      {!isLoading && !error && summary && (
        <>
          <div className="p-4 border rounded">
            <h2 className="font-semibold">Total Sales</h2>
            <div className="text-2xl">
              ${summary.totalSales?.toFixed?.(2) ?? 0}
            </div>
          </div>
          <div className="p-4 border rounded">
            <h2 className="font-semibold">Recent Orders</h2>
            <ul className="list-disc ml-5">
              {recentOrders.map(({ order: o, formattedCreatedAt }) => (
                <li key={o.id}>
                  #{o.id} — {o.status} — {formattedCreatedAt}
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </div>
  )
}
