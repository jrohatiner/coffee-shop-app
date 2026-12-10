import { useCallback, useEffect, useMemo, useRef } from 'react'

export const isCanceledRequest = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false
  const record = err as Record<string, unknown>
  return (
    record.name === 'CanceledError' ||
    record.name === 'AbortError' ||
    record.code === 'ERR_CANCELED' ||
    record.__CANCEL__ === true
  )
}

export interface LatestRequestHandle {
  signal: AbortSignal
  isCurrent: () => boolean
  settle: () => void
}

export interface LatestRequestController {
  begin: () => LatestRequestHandle
  abort: () => void
}

interface ActiveRequestEntry {
  seq: number
  controller: AbortController
  settled: boolean
}

export function useLatestRequest(): LatestRequestController {
  const seqRef = useRef(0)
  const activeRef = useRef<ActiveRequestEntry | null>(null)

  const abort = useCallback(() => {
    seqRef.current += 1
    const active = activeRef.current
    activeRef.current = null
    if (active && !active.settled) {
      active.settled = true
      active.controller.abort()
    }
  }, [])

  const begin = useCallback((): LatestRequestHandle => {
    const previous = activeRef.current
    if (previous && !previous.settled) {
      previous.settled = true
      previous.controller.abort()
    }

    const seq = ++seqRef.current
    const controller = new AbortController()
    const entry: ActiveRequestEntry = {
      seq,
      controller,
      settled: false,
    }
    activeRef.current = entry

    return {
      signal: controller.signal,
      isCurrent: () => seq === seqRef.current && !controller.signal.aborted,
      settle: () => {
        entry.settled = true
        if (activeRef.current === entry) {
          activeRef.current = null
        }
      },
    }
  }, [])

  useEffect(() => {
    return () => {
      abort()
    }
  }, [abort])

  return useMemo(() => ({ begin, abort }), [begin, abort])
}
