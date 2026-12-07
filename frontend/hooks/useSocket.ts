import { useRouter } from 'next/router'
import React, {
  createContext,
  MutableRefObject,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { io, Socket } from 'socket.io-client'
import { useAuthToken } from './useAuth'
import { clearAuthToken, useAuthUser } from './useAuth'

export type SocketView = 'orders' | 'inventory'
export type SocketCleanup = void | (() => void)

const MAX_TIMEOUT_MS = 0x7fffffff

let activeSocket: Socket | null = null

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

const detachListener = (
  socket: Socket,
  event: string,
  handler: (...args: unknown[]) => void
): void => {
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

export const createSharedSocketOptions = () => ({
  path: '/ws/socket.io',
  transports: ['websocket', 'polling'] as ('websocket' | 'polling')[],
  tryAllTransports: true,
})

export const getActiveSocketId = (): string | null => {
  if (
    activeSocket &&
    activeSocket.connected &&
    typeof activeSocket.id === 'string' &&
    activeSocket.id.trim().length > 0
  ) {
    return activeSocket.id.trim()
  }
  return null
}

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
}

const SocketContext = createContext<SocketContextValue | null>(null)

export const SocketProvider = ({ children }: { children: React.ReactNode }) => {
  const router = useRouter()
  const user = useAuthUser()
  const [socket, setSocket] = useState<Socket | null>(null)
  const [expiredTokenKey, setExpiredTokenKey] = useState<string | null>(null)

  const tokenKey =
    user !== null && typeof user.exp === 'number'
      ? `${user.user_id ?? ''}::${user.sub}::${user.exp}`
      : null
  const isLoginRoute = router?.pathname === '/login'
  const isTokenValid =
    user !== null &&
    tokenKey !== null &&
    tokenKey !== expiredTokenKey &&
    user.exp * 1000 > Date.now()
  const shouldConnect = isTokenValid && !isLoginRoute
  const sessionIdentity =
    shouldConnect && user ? `${user.user_id ?? ''}::${user.sub}` : null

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
    if (!shouldConnect || !sessionIdentity) {
      setSocket(null)
      return
    }

    let disposed = false
    const s = io(getSocketOrigin(), createSharedSocketOptions())
    activeSocket = s

    const handleConnect = () => {
      if (!disposed) {
        activeSocket = s
      }
    }

    if (typeof s.on === 'function') {
      s.on('connect', handleConnect)
    }
    setSocket(s)

    return () => {
      disposed = true
      detachListener(s, 'connect', handleConnect)
      if (typeof s.disconnect === 'function') {
        s.disconnect()
      }
      if (activeSocket === s) {
        activeSocket = null
      }
      setSocket((prev) => (prev === s ? null : prev))
    }
  }, [shouldConnect, sessionIdentity])

  const effectiveSocket = shouldConnect ? socket : null
  const contextValue = useMemo<SocketContextValue>(
    () => ({ socket: effectiveSocket }),
    [effectiveSocket]
  )

  return React.createElement(
    SocketContext.Provider,
    { value: contextValue },
    children
  )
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
  const ref = useRef<Socket | null>(null)
  const onReadyRef = useRef(onReady)

  useEffect(() => {
    onReadyRef.current = onReady
  }, [onReady])

  useEffect(() => {
    if (!enabled || !token) {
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

    if (!enabled) {
      ref.current = null
      return
    }
    let disposed = false
    const auth: Record<string, string> = { token }
    if (view) {
      auth.view = view
    }
    const s = io(
      getSocketOrigin(),
      view
        ? { path: '/ws/socket.io', auth, query: { view } }
        : { path: '/ws/socket.io', auth }
        ? { path: '/ws/socket.io', auth: { view }, query: { view } }
        : createSharedSocketOptions()
    )
    ref.current = s
    activeSocket = s
    const handleConnect = () => {
      if (!disposed) {
        activeSocket = s
      }
    }
    if (typeof s.on === 'function') {
      s.on('connect', handleConnect)
    }
    const cleanup = onReadyRef.current?.(s)
    return () => {
      disposed = true
      if (typeof cleanup === 'function') {
        cleanup()
      }
      detachListener(s, 'connect', handleConnect)
      if (typeof s.disconnect === 'function') {
        s.disconnect()
      }
      if (ref.current === s) {
        ref.current = null
      }
      if (activeSocket === s) {
        activeSocket = null
      }
    }
  }, [enabled, view, token])
  }, [hasProvider, sharedSocket, enabled, view])
  return ref
}
