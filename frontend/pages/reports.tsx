'use client'
import { useRouter } from 'next/router'
import { useAuth } from '../hooks/useAuth'
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import api from '../lib/api'
import PaginationControls from '../components/ui/PaginationControls'
import { formatReportDate } from '../lib/dateFormat'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../components/ui/Tabs'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import {
  getApiErrorDetail,
  getApiErrorStatus,
  type SalesReportOut,
} from '../types/api'

type ReportTab = 'daily' | 'weekly' | 'monthly'

export type SalesReport = Omit<SalesReportOut, 'created_at'> & {
  created_at?: string
}

type TabPageState = {
  items: SalesReport[]
  page: number
  cursorStack: (string | null)[]
  nextCursor: string | null
  hasMore: boolean
  loadedPage: number | null
  error: string | null
  isRetrying: boolean
}

const REPORT_TABS: readonly ReportTab[] = ['daily', 'weekly', 'monthly']
const DEFAULT_PAGE_SIZE = 20

const isReportTab = (value: string): value is ReportTab =>
  REPORT_TABS.some((period) => period === value)

const createInitialTabStates = (): Record<ReportTab, TabPageState> => ({
  daily: {
    items: [],
    page: 1,
    cursorStack: [null],
    nextCursor: null,
    hasMore: false,
    loadedPage: null,
    error: null,
    isRetrying: false,
  },
  weekly: {
    items: [],
    page: 1,
    cursorStack: [null],
    nextCursor: null,
    hasMore: false,
    loadedPage: null,
    error: null,
    isRetrying: false,
  },
  monthly: {
    items: [],
    page: 1,
    cursorStack: [null],
    nextCursor: null,
    hasMore: false,
    loadedPage: null,
    error: null,
    isRetrying: false,
  },
})

const isCanceledRequest = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false
  const record = err as Record<string, unknown>
  return (
    record.name === 'CanceledError' ||
    record.name === 'AbortError' ||
    record.code === 'ERR_CANCELED' ||
    record.__CANCEL__ === true
  )
}

export const ReportsPagination = memo(function ReportsPagination({
  page,
  reportsCount,
  hasMore,
  onPrevPage,
  onNextPage,
}: {
  page: number
  reportsCount: number
  hasMore: boolean
  onPrevPage: () => void
  onNextPage: () => void
}) {
  return (
    <PaginationControls
      page={page}
      itemCount={reportsCount}
      singularLabel="report"
      pluralLabel="reports"
      hasMore={hasMore}
      onPrevPage={onPrevPage}
      onNextPage={onNextPage}
    />
  )
})

export default function Reports() {
  const user = useAuth()
  const router = useRouter()
  const routerRef = useRef(router)
  routerRef.current = router
  const hasRedirectedRef = useRef(false)
  const isNonManager = user?.is_manager === false
  const userKey = user && !isNonManager ? (user.sub ?? true) : null
  const [tab, setTab] = useState<ReportTab>('daily')
  const [retryCounter, setRetryCounter] = useState(0)
  const [tabStates, setTabStates] = useState<Record<ReportTab, TabPageState>>(
    createInitialTabStates
  )

  const requestSeqRef = useRef(0)
  const tabStatesRef = useRef(tabStates)
  tabStatesRef.current = tabStates

  const activePage = tabStates[tab].page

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
    const seq = ++requestSeqRef.current
    if (!userKey) return
    if (tabStatesRef.current[tab].loadedPage === activePage) return

    let settled = false
    const controller = new AbortController()
    const targetTab = tab
    const targetPage = activePage
    const currentCursor =
      tabStatesRef.current[targetTab].cursorStack[targetPage - 1] ?? null
    const params: Record<string, string | number> = {
      limit: DEFAULT_PAGE_SIZE,
    }
    if (currentCursor) params.before_date = currentCursor

    if (
      tabStatesRef.current[targetTab].error !== null &&
      !tabStatesRef.current[targetTab].isRetrying
    ) {
      setTabStates((prev) => ({
        ...prev,
        [targetTab]: {
          ...prev[targetTab],
          error: null,
          isRetrying: false,
        },
      }))
    }

    Promise.resolve(
      api.get<SalesReport[]>(`/reports/${targetTab}`, {
        params,
        signal: controller.signal,
      })
    )
      .then((r) => {
        settled = true
        if (controller.signal.aborted || seq !== requestSeqRef.current) return
        const data: SalesReport[] = Array.isArray(r?.data) ? r.data : []
        const headerHasMore =
          r?.headers?.['x-has-more'] ?? r?.headers?.['X-Has-More']
        const headerNextCursor =
          r?.headers?.['x-next-cursor'] ?? r?.headers?.['X-Next-Cursor']
        const more =
          headerHasMore !== undefined
            ? String(headerHasMore).toLowerCase() === 'true'
            : data.length === DEFAULT_PAGE_SIZE
        const nextCursorValue =
          more &&
          typeof headerNextCursor === 'string' &&
          headerNextCursor.length > 0
            ? headerNextCursor
            : null
        setTabStates((prev) => ({
          ...prev,
          [targetTab]: {
            ...prev[targetTab],
            items: data,
            hasMore: more,
            nextCursor: nextCursorValue,
            loadedPage: targetPage,
            error: null,
            isRetrying: false,
          },
        }))
      })
      .catch((err: unknown) => {
        settled = true
        if (
          isCanceledRequest(err) ||
          controller.signal.aborted ||
          seq !== requestSeqRef.current
        ) {
          return
        }
        if (getApiErrorStatus(err) === 401) {
          setTabStates((prev) => ({
            ...prev,
            [targetTab]: {
              ...prev[targetTab],
              isRetrying: false,
            },
          }))
          return
        }
        const fallback = `Failed to load ${targetTab} sales reports`
        const detail = getApiErrorDetail(err, fallback)
        setTabStates((prev) => ({
          ...prev,
          [targetTab]: {
            ...prev[targetTab],
            items: [],
            hasMore: false,
            nextCursor: null,
            loadedPage: null,
            error: detail.trim() || fallback,
            isRetrying: false,
          },
        }))
      })

    return () => {
      if (!settled) {
        controller.abort()
      }
    }
  }, [userKey, tab, activePage, retryCounter])

  const handleRetryActiveTab = useCallback(() => {
    setTabStates((prev) => ({
      ...prev,
      [tab]: {
        ...prev[tab],
        loadedPage: null,
        isRetrying: true,
      },
    }))
    setRetryCounter((c) => c + 1)
  }, [tab])

  const handleTabChange = useCallback((v: string) => {
    if (isReportTab(v)) {
      setTab(v)
    }
  }, [])

  const handlePrevPage = useCallback(() => {
    setTabStates((prev) => {
      const current = prev[tab]
      const nextPage = Math.max(1, current.page - 1)
      if (nextPage === current.page) return prev
      return {
        ...prev,
        [tab]: {
          ...current,
          page: nextPage,
          cursorStack: current.cursorStack.slice(0, nextPage),
          error: null,
        },
      }
    })
  }, [tab])

  const handleNextPage = useCallback(() => {
    setTabStates((prev) => {
      const current = prev[tab]
      if (!current.hasMore || !current.nextCursor) return prev
      return {
        ...prev,
        [tab]: {
          ...current,
          page: current.page + 1,
          cursorStack: [
            ...current.cursorStack.slice(0, current.page),
            current.nextCursor,
          ],
          error: null,
        },
      }
    })
  }, [tab])

  if (!user || isNonManager) return null

  return (
    <div>
      <h1 className="text-2xl font-bold mb-4">Sales Reports</h1>
      <Tabs value={tab} onValueChange={handleTabChange}>
        <TabsList>
          <TabsTrigger value="daily">Daily</TabsTrigger>
          <TabsTrigger value="weekly">Weekly</TabsTrigger>
          <TabsTrigger value="monthly">Monthly</TabsTrigger>
        </TabsList>
        {REPORT_TABS.map((period) => {
          const periodState = tabStates[period]
          const isLoading =
            periodState.loadedPage !== periodState.page &&
            periodState.error === null
          const visibleItems =
            isLoading || periodState.error ? [] : periodState.items

          return (
            <TabsContent key={period} value={period}>
              {tab === period && (
                <>
                  {isLoading && (
                    <div
                      role="status"
                      aria-live="polite"
                      className="mt-4 text-sm text-ink-muted"
                    >
                      Loading {period} sales reports...
                    </div>
                  )}
                  {periodState.error && (
                    <FormErrorBanner
                      className="mt-4"
                      message={periodState.error}
                      onRetry={handleRetryActiveTab}
                      isRetrying={periodState.isRetrying}
                    />
                  )}
                  {!isLoading &&
                    !periodState.error &&
                    visibleItems.length === 0 && (
                      <div
                        role="status"
                        aria-live="polite"
                        className="mt-4 text-sm text-ink-muted"
                      >
                        No {period} sales reports available.
                      </div>
                    )}
                  <ul
                    className={
                      visibleItems.length > 0
                        ? 'mt-4 flex flex-col gap-2'
                        : 'hidden'
                    }
                  >
                    {visibleItems.map((r) => {
                      const formattedPeriodDate = formatReportDate(
                        r.created_at,
                        r.report_type
                      )
                      return (
                        <li
                          key={r.id}
                          className="border rounded p-3 break-words"
                        >
                          <strong>{r.report_type.toUpperCase()}</strong>
                          {formattedPeriodDate
                            ? ` — ${formattedPeriodDate}`
                            : ''}{' '}
                          — ${r.total_sales?.toFixed?.(2) ?? 0}
                        </li>
                      )
                    })}
                  </ul>
                  <ReportsPagination
                    page={periodState.page}
                    reportsCount={visibleItems.length}
                    hasMore={
                      !isLoading && !periodState.error && periodState.hasMore
                    }
                    onPrevPage={handlePrevPage}
                    onNextPage={handleNextPage}
                  />
                </>
              )}
            </TabsContent>
          )
        })}
      </Tabs>
    </div>
  )
}
