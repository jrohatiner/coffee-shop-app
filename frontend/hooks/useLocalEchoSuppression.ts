import { useCallback, useEffect, useMemo, useRef } from 'react'
import { unrefTimer } from '../types/api'

export const LOCAL_SOCKET_ECHO_TTL_MS = 1500

export type EchoSocketLike =
  | {
      connected?: boolean
      id?: string | null
    }
  | null
  | undefined

export function shouldTrackLocalEcho(socket: EchoSocketLike): boolean {
  return !(socket?.connected && socket?.id)
}

export interface LocalEchoToken {
  timer: ReturnType<typeof setTimeout> | null
}

export interface LocalEchoQueue {
  reserve: () => LocalEchoToken
  arm: (token: LocalEchoToken | null | undefined) => void
  disarm: (token: LocalEchoToken | null | undefined) => void
  armImmediate: () => LocalEchoToken
  consume: () => boolean
  clear: () => void
}

export interface LocalEchoKeyedMap<K = number> {
  reserve: (id: K) => void
  arm: (id: K) => void
  disarm: (id: K) => void
  consume: (id?: K | null) => boolean
  clear: () => void
}

export interface LocalEchoSuppression {
  queue: (channel?: string) => LocalEchoQueue
  keyed: <K = number>(channel?: string) => LocalEchoKeyedMap<K>
  clearAll: () => void
}

export function useLocalEchoSuppression(
  ttlMs: number = LOCAL_SOCKET_ECHO_TTL_MS
): LocalEchoSuppression {
  const ttlRef = useRef(ttlMs)
  ttlRef.current = ttlMs

  const unmountedRef = useRef(false)
  const queuesRef = useRef<Map<string, LocalEchoQueue>>(new Map())
  const keyedMapsRef = useRef<Map<string, LocalEchoKeyedMap<unknown>>>(
    new Map()
  )

  const clearAll = useCallback(() => {
    queuesRef.current.forEach((entry) => entry.clear())
    keyedMapsRef.current.forEach((entry) => entry.clear())
  }, [])

  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      clearAll()
    }
  }, [clearAll])

  const queue = useCallback((channel = 'default'): LocalEchoQueue => {
    const existing = queuesRef.current.get(channel)
    if (existing) {
      return existing
    }

    const entries: LocalEchoToken[] = []

    const arm = (token: LocalEchoToken | null | undefined): void => {
      if (!token || unmountedRef.current) return
      const idx = entries.indexOf(token)
      if (idx === -1) return
      if (token.timer !== null) {
        clearTimeout(token.timer)
        token.timer = null
      }
      const expiry = setTimeout(() => {
        if (token.timer === expiry) {
          token.timer = null
        }
        const expIdx = entries.indexOf(token)
        if (expIdx !== -1) {
          entries.splice(expIdx, 1)
        }
      }, ttlRef.current)
      unrefTimer(expiry)
      token.timer = expiry
    }

    const reserve = (): LocalEchoToken => {
      const token: LocalEchoToken = { timer: null }
      if (!unmountedRef.current) {
        entries.push(token)
      }
      return token
    }

    const disarm = (token: LocalEchoToken | null | undefined): void => {
      if (!token) return
      if (token.timer !== null) {
        clearTimeout(token.timer)
        token.timer = null
      }
      const idx = entries.indexOf(token)
      if (idx !== -1) {
        entries.splice(idx, 1)
      }
    }

    const armImmediate = (): LocalEchoToken => {
      const token = reserve()
      arm(token)
      return token
    }

    const consume = (): boolean => {
      if (entries.length === 0) {
        return false
      }
      const token = entries.shift()
      if (token && token.timer !== null) {
        clearTimeout(token.timer)
        token.timer = null
      }
      return true
    }

    const clear = (): void => {
      for (const token of entries) {
        if (token.timer !== null) {
          clearTimeout(token.timer)
          token.timer = null
        }
      }
      entries.length = 0
    }

    const instance: LocalEchoQueue = {
      reserve,
      arm,
      disarm,
      armImmediate,
      consume,
      clear,
    }
    queuesRef.current.set(channel, instance)
    return instance
  }, [])

  const keyed = useCallback(
    <K = number>(channel = 'default'): LocalEchoKeyedMap<K> => {
      const existing = keyedMapsRef.current.get(channel)
      if (existing) {
        return existing as LocalEchoKeyedMap<K>
      }

      const entries = new Map<K, ReturnType<typeof setTimeout> | null>()

      const reserve = (id: K): void => {
        if (unmountedRef.current) return
        const prev = entries.get(id)
        if (prev) {
          clearTimeout(prev)
        }
        entries.set(id, null)
      }

      const arm = (id: K): void => {
        if (unmountedRef.current || !entries.has(id)) return
        const prev = entries.get(id)
        if (prev) {
          clearTimeout(prev)
        }
        const expiry = setTimeout(() => {
          if (entries.get(id) === expiry) {
            entries.delete(id)
          }
        }, ttlRef.current)
        unrefTimer(expiry)
        entries.set(id, expiry)
      }

      const disarm = (id: K): void => {
        const prev = entries.get(id)
        if (prev) {
          clearTimeout(prev)
        }
        entries.delete(id)
      }

      const consume = (id?: K | null): boolean => {
        if (id != null) {
          if (!entries.has(id)) {
            return false
          }
          const timer = entries.get(id)
          if (timer) {
            clearTimeout(timer)
          }
          entries.delete(id)
          return true
        }

        if (entries.size === 0) {
          return false
        }
        const firstEntry = entries.entries().next().value
        if (!firstEntry) {
          return false
        }
        const [firstId, timer] = firstEntry
        if (timer) {
          clearTimeout(timer)
        }
        entries.delete(firstId)
        return true
      }

      const clear = (): void => {
        entries.forEach((timer) => {
          if (timer) {
            clearTimeout(timer)
          }
        })
        entries.clear()
      }

      const instance: LocalEchoKeyedMap<K> = {
        reserve,
        arm,
        disarm,
        consume,
        clear,
      }
      keyedMapsRef.current.set(channel, instance as LocalEchoKeyedMap<unknown>)
      return instance
    },
    []
  )

  return useMemo(
    () => ({
      queue,
      keyed,
      clearAll,
    }),
    [queue, keyed, clearAll]
  )
}
