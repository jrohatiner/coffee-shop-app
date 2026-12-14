import { useRouter } from 'next/router'
import React, { useEffect, useState } from 'react'
import { SocketConnectionStatus, useSocketStatus } from '../hooks/useSocket'

export type LiveSyncBannerProps = {
  onRefresh: () => void | Promise<unknown>
  statusOverride?: SocketConnectionStatus
  onReconnectOverride?: () => void
  initialGraceMs?: number
}

const DEFAULT_INITIAL_GRACE_MS = 2000

const unrefTimer = (timer: ReturnType<typeof setTimeout>): void => {
  if (
    timer &&
    typeof timer === 'object' &&
    'unref' in timer &&
    typeof (timer as { unref?: unknown }).unref === 'function'
  ) {
    ;(timer as { unref: () => void }).unref()
  }
}

const getStatusMessage = (status: SocketConnectionStatus): string => {
  if (status === 'auth_error') {
    return 'Live updates paused because your session expired. Sign in again to restore live sync.'
  }
  if (status === 'reconnecting' || status === 'connecting') {
    return 'Reconnecting to live updates. Changes from other terminals may be delayed.'
  }
  return 'Live updates paused. Changes from other terminals may not appear until reconnected.'
}

export const LiveSyncBanner = ({
  onRefresh,
  statusOverride,
  onReconnectOverride,
  initialGraceMs = DEFAULT_INITIAL_GRACE_MS,
}: LiveSyncBannerProps) => {
  const router = useRouter()
  const socketStatus = useSocketStatus()
  const status = statusOverride ?? socketStatus.status
  const reconnectNow = onReconnectOverride ?? socketStatus.reconnectNow

  const [graceElapsed, setGraceElapsed] = useState(initialGraceMs <= 0)
  const [isRefreshing, setIsRefreshing] = useState(false)

  useEffect(() => {
    if (status !== 'connecting') {
      return
    }
    if (initialGraceMs <= 0) {
      setGraceElapsed(true)
      return
    }
    setGraceElapsed(false)
    const timer = setTimeout(() => {
      setGraceElapsed(true)
    }, initialGraceMs)
    unrefTimer(timer)
    return () => {
      clearTimeout(timer)
    }
  }, [status, initialGraceMs])

  if (router?.pathname === '/login') {
    return null
  }

  if (status === 'connected') {
    return null
  }

  if (status === 'connecting' && !graceElapsed) {
    return null
  }

  const handleRefresh = () => {
    setIsRefreshing(true)
    Promise.resolve(onRefresh()).finally(() => {
      setIsRefreshing(false)
    })
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="live-sync-banner"
      data-socket-status={status}
      className="w-full rounded-lg border border-warning-border-subtle bg-warning-surface px-4 py-2.5 flex flex-wrap items-center justify-between gap-3"
    >
      <div className="flex items-center gap-2 text-warning-ink min-w-0">
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-5 w-5 shrink-0 text-warning-solid"
        >
          <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
        <p className="text-sm leading-5 text-warning-ink">
          {getStatusMessage(status)}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={reconnectNow}
          className="px-3 py-1.5 rounded-lg bg-warning-solid text-ink-inverse text-xs font-medium hover:bg-warning-solid-hover transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-warning-solid"
        >
          Reconnect now
        </button>
        <button
          type="button"
          onClick={handleRefresh}
          disabled={isRefreshing}
          className="px-3 py-1.5 rounded-lg bg-surface-card border border-subtle text-ink-primary text-xs font-medium hover:bg-surface-page transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {isRefreshing ? 'Refreshing...' : 'Refresh data'}
        </button>
      </div>
    </div>
  )
}

export default LiveSyncBanner
