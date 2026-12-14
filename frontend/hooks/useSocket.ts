import { useRouter } from 'next/router'
import React, {
  createContext,
  MutableRefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { Socket } from 'socket.io-client'
import { clearAuthToken, useAuthToken, useAuthUser } from './useAuth'
import {
  clearActiveSocket,
  getActiveSocketId,
  setActiveSocket,
} from '../lib/socketId'

export { getActiveSocketId }

export type SocketView = 'orders' | 'inventory'
export type SocketCleanup = void | (() => void)
export type SocketConnectionStatus =
  'connected' | 'connecting' | 'reconnecting' | 'disconnected' | 'auth_error'

export type SocketStatusValue = {
  status: SocketConnectionStatus
  reconnectNow: () => void
}

export const REALTIME_ROUTES: ReadonlySet<string> = new Set([
  '/orders',
  '/inventory',
])

const MAX_TIMEOUT_MS = 0x7fffffff

type EventEmitterLike = {
  on?: (event: string, fn: (...args: unknown[]) => void) => unknown
  off?: (event: string, fn: (...args: unknown[]) => void) => unknown
  removeListener?: (event: string, fn: (...args: unknown[]) => void) => unknown
}

type SocketWithManager = Socket & {
  io?: EventEmitterLike & {
    opts?: {
      reconnection?: boolean
    }
  }
}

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

export const detachSocketListener = (
  socket: Socket | null | undefined,
  event: string,
  handler: (...args: unknown[]) => void
): void => {
  if (!socket) {
    return
  }
  if (typeof socket.off === 'function') {
    socket.off(event, handler)
  } else if (
    typeof (socket as unknown as { removeListener?: unknown })
      .removeListener === 'function'
  ) {
    ;(
      socket as unknown as {
        removeListener: (ev: string, fn: (...args: unknown[]) => void) => void
      }
    ).removeListener(event, handler)
  }
}

const attachListener = (
  emitter: EventEmitterLike | undefined,
  event: string,
  handler: (...args: unknown[]) => void
): void => {
  if (emitter && typeof emitter.on === 'function') {
    emitter.on(event, handler)
  }
}

const detachListener = (
  emitter: EventEmitterLike | undefined,
  event: string,
  handler: (...args: unknown[]) => void
): void => {
  if (!emitter) return
  if (typeof emitter.off === 'function') {
    emitter.off(event, handler)
  } else if (typeof emitter.removeListener === 'function') {
    emitter.removeListener(event, handler)
  }
}

const isAuthConnectError = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string'
      ? /connection rejected|unauthori[sz]ed|unauthenticated|forbidden|invalid token|expired token|jwt|auth/i.test(
          err
        )
      : false
  }
  const record = err as {
    message?: unknown
    data?: { status?: unknown; code?: unknown; message?: unknown }
  }
  const status = record.data?.status ?? record.data?.code
  if (status === 401 || status === 403) {
    return true
  }
  const message =
    typeof record.message === 'string'
      ? record.message
      : typeof record.data?.message === 'string'
        ? record.data.message
        : ''
  if (!message) return false
  return /connection rejected|unauthori[sz]ed|unauthenticated|forbidden|invalid token|expired token|jwt|auth/i.test(
    message
  )
}

export const createSharedSocketOptions = (token?: string) => ({
  path: '/ws/socket.io',
  transports: ['websocket', 'polling'] as ('websocket' | 'polling')[],
  tryAllTransports: true,
  ...(token ? { auth: { token } } : {}),
})

export const getSocketOrigin = (): string | undefined => {
  const configured =
    process.env.NEXT_PUBLIC_SOCKET_URL?.trim() ||
    process.env.NEXT_PUBLIC_API_URL?.trim()
  const rawUrl =
    configured ||
    (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:8000')

  if (!rawUrl || rawUrl.startsWith('/')) {
    return undefined
  }

  try {
    return new URL(rawUrl).origin
  } catch {
    return rawUrl.replace(/\/+$/, '')
  }
}

type SocketContextValue = {
  socket: Socket | null
  status: SocketConnectionStatus
  reconnectNow: () => void
}

const SocketContext = createContext<SocketContextValue | null>(null)

export const SocketProvider = ({ children }: { children: React.ReactNode }) => {
  const router = useRouter()
  const routerRef = useRef(router)
  routerRef.current = router
  const user = useAuthUser()
  const userExpRef = useRef<number | null>(null)
  userExpRef.current = user?.exp ?? null
  const token = useAuthToken()
  const [socket, setSocket] = useState<Socket | null>(null)
  const socketRef = useRef<Socket | null>(null)
  const [status, setStatus] = useState<SocketConnectionStatus>('disconnected')
  const [expiredTokenKey, setExpiredTokenKey] = useState<string | null>(null)
  const [reconnectTick, setReconnectTick] = useState(0)

  const tokenKey =
    user !== null && typeof user.exp === 'number'
      ? `${user.user_id ?? ''}::${user.sub}::${user.exp}`
      : null
  const pathname = router?.pathname ?? ''
  const isRealtimeRoute = REALTIME_ROUTES.has(pathname)
  const isTokenValid =
    user !== null &&
    token !== null &&
    token.trim().length > 0 &&
    tokenKey !== null &&
    tokenKey !== expiredTokenKey &&
    user.exp * 1000 > Date.now()
  const shouldConnect = isTokenValid && isRealtimeRoute
  const sessionIdentity =
    shouldConnect && user ? `${user.user_id ?? ''}::${user.sub}` : null
  const activeToken = shouldConnect ? token : null

  useEffect(() => {
    if (!user || typeof user.exp !== 'number' || !tokenKey) {
      return
    }

    const expMs = user.exp * 1000
    let timer: ReturnType<typeof setTimeout> | null = null
    let cancelled = false

    const expireNow = () => {
      if (cancelled) return
      setExpiredTokenKey(tokenKey)
      clearAuthToken()
    }

    const scheduleCheck = () => {
      const remainingMs = expMs - Date.now()
      if (remainingMs <= 0) {
        expireNow()
        return
      }
      timer = setTimeout(
        () => {
          if (cancelled) return
          if (expMs - Date.now() <= 0) {
            expireNow()
          } else {
            scheduleCheck()
          }
        },
        Math.min(remainingMs, MAX_TIMEOUT_MS)
      )
      unrefTimer(timer)
    }

    scheduleCheck()

    return () => {
      cancelled = true
      if (timer !== null) {
        clearTimeout(timer)
      }
    }
  }, [user, tokenKey])

  useEffect(() => {
    if (
      !shouldConnect ||
      typeof window === 'undefined' ||
      typeof Storage === 'undefined'
    ) {
      return
    }

    let targetStorage: Storage | null = null
    try {
      if (window.localStorage instanceof Storage) {
        targetStorage = window.localStorage
      }
    } catch {
      targetStorage = null
    }
    if (!targetStorage) {
      return
    }

    const proto = Storage.prototype
    const originalRemoveItem = proto.removeItem
    const originalClear = proto.clear
    let syncing = false

    const handleClearedIfMissing = (instance: Storage) => {
      if (syncing || instance !== targetStorage) return
      try {
        if (targetStorage.getItem('token') === null) {
          syncing = true
          clearAuthToken()
        }
      } finally {
        syncing = false
      }
    }

    proto.removeItem = function (this: Storage, key: string): void {
      originalRemoveItem.call(this, key)
      if (key === 'token') {
        handleClearedIfMissing(this)
      }
    }

    proto.clear = function (this: Storage): void {
      originalClear.call(this)
      handleClearedIfMissing(this)
    }

    return () => {
      if (proto.removeItem !== originalRemoveItem) {
        proto.removeItem = originalRemoveItem
      }
      if (proto.clear !== originalClear) {
        proto.clear = originalClear
      }
    }
  }, [shouldConnect])

  useEffect(() => {
    if (!shouldConnect || !sessionIdentity || !activeToken) {
      socketRef.current = null
      setSocket(null)
      setStatus((prev) =>
        prev === 'auth_error' ? 'auth_error' : 'disconnected'
      )
      return
    }

    let disposed = false
    let activeInstance: SocketWithManager | null = null
    let handleConnect: (() => void) | null = null
    let handleDisconnect: (() => void) | null = null
    let handleReconnectAttempt: (() => void) | null = null
    let handleReconnect: (() => void) | null = null
    let handleReconnectError: (() => void) | null = null
    let handleConnectError: ((err?: unknown) => void) | null = null

    void import('socket.io-client')
      .then(({ io }) => {
        if (disposed) {
          return
        }
        const s = io(
          getSocketOrigin(),
          createSharedSocketOptions(activeToken)
        ) as SocketWithManager
        activeInstance = s
        socketRef.current = s
        setActiveSocket(s)
        setStatus(s.connected ? 'connected' : 'connecting')

        handleConnect = () => {
          if (!disposed) {
            setActiveSocket(s)
            setStatus('connected')
          }
        }

        handleDisconnect = () => {
          if (!disposed) {
            setStatus((prev) =>
              prev === 'auth_error' ? 'auth_error' : 'disconnected'
            )
          }
        }

        handleReconnectAttempt = () => {
          if (!disposed) {
            setStatus((prev) =>
              prev === 'auth_error' ? 'auth_error' : 'reconnecting'
            )
          }
        }

        handleReconnect = () => {
          if (!disposed) {
            setActiveSocket(s)
            setStatus('connected')
          }
        }

        handleReconnectError = () => {
          if (!disposed) {
            setStatus((prev) =>
              prev === 'auth_error' ? 'auth_error' : 'disconnected'
            )
          }
        }

        handleConnectError = (err?: unknown) => {
          if (disposed) return
          const exp = userExpRef.current
          const tokenExpired =
            !activeToken || (exp !== null && exp * 1000 <= Date.now())
          if (tokenExpired || isAuthConnectError(err)) {
            if (s.io?.opts) {
              s.io.opts.reconnection = false
            }
            setStatus('auth_error')
            if (typeof s.disconnect === 'function') {
              s.disconnect()
            }
            clearActiveSocket(s)
            clearAuthToken()
            if (routerRef.current?.pathname !== '/login') {
              routerRef.current?.push('/login')
            }
            return
          }
          setStatus('disconnected')
        }

        attachListener(s, 'connect', handleConnect)
        attachListener(s, 'disconnect', handleDisconnect)
        attachListener(s, 'connect_error', handleConnectError)
        attachListener(s, 'reconnect_attempt', handleReconnectAttempt)
        attachListener(s, 'reconnect', handleReconnect)
        attachListener(s, 'reconnect_error', handleReconnectError)
        attachListener(s, 'reconnect_failed', handleReconnectError)

        const manager = s.io
        attachListener(manager, 'reconnect_attempt', handleReconnectAttempt)
        attachListener(manager, 'reconnect', handleReconnect)
        attachListener(manager, 'reconnect_error', handleReconnectError)
        attachListener(manager, 'reconnect_failed', handleReconnectError)

        setSocket(s)
      })
      .catch(() => {
        // Ignore dynamic import failures during teardown or network interruption
      })

    return () => {
      disposed = true
      const s = activeInstance
      if (s) {
        if (handleConnect) {
          detachListener(s, 'connect', handleConnect)
        }
        if (handleDisconnect) {
          detachListener(s, 'disconnect', handleDisconnect)
        }
        if (handleConnectError) {
          detachListener(s, 'connect_error', handleConnectError)
        }
        if (handleReconnectAttempt) {
          detachListener(s, 'reconnect_attempt', handleReconnectAttempt)
        }
        if (handleReconnect) {
          detachListener(s, 'reconnect', handleReconnect)
        }
        if (handleReconnectError) {
          detachListener(s, 'reconnect_error', handleReconnectError)
          detachListener(s, 'reconnect_failed', handleReconnectError)
        }

        const manager = s.io
        if (handleReconnectAttempt) {
          detachListener(manager, 'reconnect_attempt', handleReconnectAttempt)
        }
        if (handleReconnect) {
          detachListener(manager, 'reconnect', handleReconnect)
        }
        if (handleReconnectError) {
          detachListener(manager, 'reconnect_error', handleReconnectError)
          detachListener(manager, 'reconnect_failed', handleReconnectError)
        }

        if (typeof s.disconnect === 'function') {
          s.disconnect()
        }
        clearActiveSocket(s)
        if (socketRef.current === s) {
          socketRef.current = null
        }
        setSocket((prev) => (prev === s ? null : prev))
      }
    }
  }, [shouldConnect, sessionIdentity, activeToken, reconnectTick])

  const reconnectNow = useCallback(() => {
    if (!shouldConnect || !token) {
      if (status === 'auth_error' && routerRef.current?.pathname !== '/login') {
        routerRef.current?.push('/login')
      }
      return
    }
    setStatus('reconnecting')
    const current = socketRef.current as
      | (SocketWithManager & {
          auth?: Record<string, unknown>
          connect?: () => unknown
        })
      | null
    if (current && typeof current.connect === 'function') {
      current.auth = { token }
      current.connect()
      return
    }
    setReconnectTick((tick) => tick + 1)
  }, [shouldConnect, token, status])

  const effectiveSocket = shouldConnect ? socket : null
  const contextValue = useMemo<SocketContextValue>(
    () => ({
      socket: effectiveSocket,
      status,
      reconnectNow,
    }),
    [effectiveSocket, status, reconnectNow]
  )

  return React.createElement(
    SocketContext.Provider,
    { value: contextValue },
    children
  )
}

const NOOP_RECONNECT = () => {}

export const useSocketStatus = (): SocketStatusValue => {
  const context = useContext(SocketContext)
  if (!context) {
    return {
      status: 'connected',
      reconnectNow: NOOP_RECONNECT,
    }
  }
  return {
    status: context.status,
    reconnectNow: context.reconnectNow,
  }
}

export const useSocket = (
  onReady?: (socket: Socket) => SocketCleanup,
  enabled = true,
  view?: SocketView
): MutableRefObject<Socket | null> => {
  const token = useAuthToken()
  const context = useContext(SocketContext)
  const hasProvider = context !== null
  const sharedSocket = context ? context.socket : null
  const fallbackToken = hasProvider ? null : token
  const ref = useRef<Socket | null>(null)
  const onReadyRef = useRef(onReady)

  useEffect(() => {
    onReadyRef.current = onReady
  }, [onReady])

  useEffect(() => {
    if (hasProvider) {
      if (!enabled || !sharedSocket) {
        ref.current = null
        return
      }
      ref.current = sharedSocket
      const cleanup = onReadyRef.current?.(sharedSocket)
      return () => {
        if (typeof cleanup === 'function') {
          cleanup()
        }
        if (ref.current === sharedSocket) {
          ref.current = null
        }
      }
    }

    if (!enabled || !fallbackToken) {
      ref.current = null
      return
    }

    let disposed = false
    let activeInstance: Socket | null = null
    let handleConnect: (() => void) | null = null
    let cleanup: SocketCleanup

    const auth: Record<string, string> = { token: fallbackToken }
    if (view) {
      auth.view = view
    }
    const options = view
      ? { path: '/ws/socket.io', auth, query: { view } }
      : { path: '/ws/socket.io', auth }

    void import('socket.io-client')
      .then(({ io }) => {
        if (disposed) {
          return
        }
        const s = io(getSocketOrigin(), options)
        activeInstance = s
        ref.current = s
        setActiveSocket(s)
        handleConnect = () => {
          if (!disposed) {
            setActiveSocket(s)
          }
        }
        if (typeof s.on === 'function') {
          s.on('connect', handleConnect)
        }
        cleanup = onReadyRef.current?.(s)
      })
      .catch(() => {
        // Ignore dynamic import failures during teardown or network interruption
      })
    return () => {
      disposed = true
      if (typeof cleanup === 'function') {
        cleanup()
      }
      const s = activeInstance
      if (s) {
        if (handleConnect) {
          detachSocketListener(s, 'connect', handleConnect)
        }
        if (typeof s.disconnect === 'function') {
          s.disconnect()
        }
        if (ref.current === s) {
          ref.current = null
        }
        clearActiveSocket(s)
      }
    }
  }, [hasProvider, sharedSocket, enabled, view, fallbackToken])
  return ref
}
