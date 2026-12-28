import { MutableRefObject, useCallback, useMemo, useRef, useState } from 'react'
import {
  createInitialCursorStack,
  type CursorStackState,
  getCurrentCursor,
  type PaginationHeadersLike,
  type ParsedPaginationHeaders,
  parsePaginationHeaders,
  popCursorPage,
  pushCursorPage,
} from '../lib/pagination'

export interface CursorPaginationSnapshot extends CursorStackState {
  currentCursor: string | null
  hasMore: boolean
  nextCursor: string | null
}

export interface RewindPageOptions {
  clearNextCursor?: boolean
}

export interface UseCursorPaginationResult extends CursorPaginationSnapshot {
  stateRef: MutableRefObject<CursorPaginationSnapshot>
  applyHeaders: (
    headers: PaginationHeadersLike,
    itemCount: number,
    pageSize: number
  ) => ParsedPaginationHeaders
  clearPageMeta: () => void
  setHasMore: (hasMore: boolean) => void
  clearNextCursor: () => void
  reset: () => void
  rewindPage: (options?: RewindPageOptions) => boolean
  advancePage: (cursor?: string | null) => boolean
}

export function useCursorPagination(): UseCursorPaginationResult {
  const [stack, setStack] = useState<CursorStackState>(createInitialCursorStack)
  const [hasMore, setHasMoreState] = useState<boolean>(false)
  const [nextCursor, setNextCursorState] = useState<string | null>(null)

  const currentCursor = getCurrentCursor(stack)

  const stateRef = useRef<CursorPaginationSnapshot>({
    page: stack.page,
    cursorStack: stack.cursorStack,
    currentCursor,
    hasMore,
    nextCursor,
  })
  stateRef.current = {
    page: stack.page,
    cursorStack: stack.cursorStack,
    currentCursor,
    hasMore,
    nextCursor,
  }

  const applyHeaders = useCallback(
    (
      headers: PaginationHeadersLike,
      itemCount: number,
      pageSize: number
    ): ParsedPaginationHeaders => {
      const parsed = parsePaginationHeaders(headers, itemCount, pageSize)
      stateRef.current = {
        ...stateRef.current,
        hasMore: parsed.hasMore,
        nextCursor: parsed.nextCursor,
      }
      setHasMoreState(parsed.hasMore)
      setNextCursorState(parsed.nextCursor)
      return parsed
    },
    []
  )

  const clearPageMeta = useCallback(() => {
    stateRef.current = {
      ...stateRef.current,
      hasMore: false,
      nextCursor: null,
    }
    setHasMoreState(false)
    setNextCursorState(null)
  }, [])

  const setHasMore = useCallback((value: boolean) => {
    stateRef.current = {
      ...stateRef.current,
      hasMore: value,
    }
    setHasMoreState(value)
  }, [])

  const clearNextCursor = useCallback(() => {
    stateRef.current = {
      ...stateRef.current,
      nextCursor: null,
    }
    setNextCursorState(null)
  }, [])

  const reset = useCallback(() => {
    const initial = createInitialCursorStack()
    stateRef.current = {
      ...stateRef.current,
      page: initial.page,
      cursorStack: initial.cursorStack,
      currentCursor: getCurrentCursor(initial),
      nextCursor: null,
    }
    setNextCursorState(null)
    setStack(initial)
  }, [])

  const rewindPage = useCallback((options?: RewindPageOptions): boolean => {
    const current = stateRef.current
    const next = popCursorPage(current)
    if (next === current) {
      return false
    }
    const nextCursorValue = options?.clearNextCursor ? null : current.nextCursor
    stateRef.current = {
      ...current,
      page: next.page,
      cursorStack: next.cursorStack,
      currentCursor: getCurrentCursor(next),
      nextCursor: nextCursorValue,
    }
    setStack((prev) => popCursorPage(prev))
    if (options?.clearNextCursor) {
      setNextCursorState(null)
    }
    return true
  }, [])

  const advancePage = useCallback((cursor?: string | null): boolean => {
    const current = stateRef.current
    const cursorToUse = cursor !== undefined ? cursor : current.nextCursor
    if (!cursorToUse) {
      return false
    }
    const next = pushCursorPage(current, cursorToUse)
    if (next === current) {
      return false
    }
    stateRef.current = {
      ...current,
      page: next.page,
      cursorStack: next.cursorStack,
      currentCursor: getCurrentCursor(next),
    }
    setStack((prev) => pushCursorPage(prev, cursorToUse))
    return true
  }, [])

  return useMemo(
    () => ({
      page: stack.page,
      cursorStack: stack.cursorStack,
      currentCursor,
      hasMore,
      nextCursor,
      stateRef,
      applyHeaders,
      clearPageMeta,
      setHasMore,
      clearNextCursor,
      reset,
      rewindPage,
      advancePage,
    }),
    [
      stack.page,
      stack.cursorStack,
      currentCursor,
      hasMore,
      nextCursor,
      applyHeaders,
      clearPageMeta,
      setHasMore,
      clearNextCursor,
      reset,
      rewindPage,
      advancePage,
    ]
  )
}
