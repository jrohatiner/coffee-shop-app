import { MutableRefObject, useEffect, useRef } from 'react'
import { io, Socket } from 'socket.io-client'

export type SocketView = 'orders' | 'inventory'

let activeSocket: Socket | null = null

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

export const useSocket = (
  onReady?: (socket: Socket) => void,
  enabled = true,
  view?: SocketView
): MutableRefObject<Socket | null> => {
  const ref = useRef<Socket | null>(null)
  const onReadyRef = useRef(onReady)

  useEffect(() => {
    onReadyRef.current = onReady
  }, [onReady])

  useEffect(() => {
    if (!enabled) {
      ref.current = null
      return
    }
    let disposed = false
    const s = io(
      getSocketOrigin(),
      view
        ? { path: '/ws/socket.io', auth: { view }, query: { view } }
        : { path: '/ws/socket.io' }
    )
    ref.current = s
    activeSocket = s
    s.on('connect', () => {
      if (!disposed) {
        activeSocket = s
      }
    })
    onReadyRef.current?.(s)
    return () => {
      disposed = true
      s.disconnect()
      if (ref.current === s) {
        ref.current = null
      }
      if (activeSocket === s) {
        activeSocket = null
      }
    }
  }, [enabled, view])
  return ref
}
