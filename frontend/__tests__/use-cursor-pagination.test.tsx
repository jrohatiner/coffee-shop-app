import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import {
  useCursorPagination,
  type UseCursorPaginationResult,
} from '../hooks/useCursorPagination'

function renderHook(): {
  getResult: () => UseCursorPaginationResult
  unmount: () => void
} {
  let latest!: UseCursorPaginationResult

  function Harness() {
    latest = useCursorPagination()
    return null
  }

  let renderer!: TestRenderer.ReactTestRenderer
  act(() => {
    renderer = TestRenderer.create(<Harness />)
  })

  return {
    getResult: () => latest,
    unmount: () => {
      act(() => {
        renderer.unmount()
      })
    },
  }
}

describe('useCursorPagination', () => {
  test('initializes on page 1 with empty metadata and synchronized stateRef', () => {
    const { getResult, unmount } = renderHook()
    const result = getResult()

    expect(result.page).toBe(1)
    expect(result.cursorStack).toEqual([null])
    expect(result.currentCursor).toBeNull()
    expect(result.hasMore).toBe(false)
    expect(result.nextCursor).toBeNull()
    expect(result.stateRef.current).toEqual({
      page: 1,
      cursorStack: [null],
      currentCursor: null,
      hasMore: false,
      nextCursor: null,
    })

    unmount()
  })

  test('applyHeaders, setHasMore, and clearPageMeta update state and stateRef synchronously', () => {
    const { getResult, unmount } = renderHook()

    act(() => {
      const parsed = getResult().applyHeaders(
        { 'X-Has-More': 'true', 'X-Next-Cursor': 'cursor-p2' },
        20,
        20
      )
      expect(parsed).toEqual({ hasMore: true, nextCursor: 'cursor-p2' })
      expect(getResult().stateRef.current.hasMore).toBe(true)
      expect(getResult().stateRef.current.nextCursor).toBe('cursor-p2')
    })

    expect(getResult().hasMore).toBe(true)
    expect(getResult().nextCursor).toBe('cursor-p2')

    act(() => {
      getResult().clearPageMeta()
      expect(getResult().stateRef.current.hasMore).toBe(false)
      expect(getResult().stateRef.current.nextCursor).toBeNull()
    })

    expect(getResult().hasMore).toBe(false)
    expect(getResult().nextCursor).toBeNull()

    act(() => {
      getResult().setHasMore(true)
      expect(getResult().stateRef.current.hasMore).toBe(true)
    })

    expect(getResult().hasMore).toBe(true)
    expect(getResult().nextCursor).toBeNull()

    act(() => {
      getResult().applyHeaders(
        { 'X-Has-More': 'true', 'X-Next-Cursor': 'cursor-stale' },
        20,
        20
      )
      expect(getResult().stateRef.current.hasMore).toBe(true)
      expect(getResult().stateRef.current.nextCursor).toBe('cursor-stale')
      getResult().clearNextCursor()
      expect(getResult().stateRef.current.hasMore).toBe(true)
      expect(getResult().stateRef.current.nextCursor).toBeNull()
    })

    expect(getResult().hasMore).toBe(true)
    expect(getResult().nextCursor).toBeNull()

    unmount()
  })

  test('advancePage, rewindPage, and reset manage cursor stack and keep actions stable', () => {
    const { getResult, unmount } = renderHook()
    const initialActions = {
      applyHeaders: getResult().applyHeaders,
      clearPageMeta: getResult().clearPageMeta,
      setHasMore: getResult().setHasMore,
      clearNextCursor: getResult().clearNextCursor,
      reset: getResult().reset,
      rewindPage: getResult().rewindPage,
      advancePage: getResult().advancePage,
    }

    // Cannot rewind from page 1 or advance without a cursor
    act(() => {
      expect(getResult().rewindPage()).toBe(false)
      expect(getResult().advancePage()).toBe(false)
      expect(getResult().advancePage('')).toBe(false)
    })
    expect(getResult().page).toBe(1)

    // Apply headers and advance using stored nextCursor
    act(() => {
      getResult().applyHeaders(
        { 'x-has-more': 'true', 'x-next-cursor': 'cursor-p2' },
        20,
        20
      )
      expect(getResult().advancePage()).toBe(true)
      expect(getResult().stateRef.current.page).toBe(2)
      expect(getResult().stateRef.current.currentCursor).toBe('cursor-p2')
    })

    expect(getResult().page).toBe(2)
    expect(getResult().cursorStack).toEqual([null, 'cursor-p2'])
    expect(getResult().currentCursor).toBe('cursor-p2')

    // Advance with explicit cursor
    act(() => {
      expect(getResult().advancePage('cursor-p3')).toBe(true)
    })

    expect(getResult().page).toBe(3)
    expect(getResult().cursorStack).toEqual([null, 'cursor-p2', 'cursor-p3'])
    expect(getResult().currentCursor).toBe('cursor-p3')

    // Rewind with clearNextCursor: true clears nextCursor synchronously
    act(() => {
      getResult().applyHeaders(
        { 'x-has-more': 'true', 'x-next-cursor': 'cursor-p4' },
        20,
        20
      )
      expect(getResult().rewindPage({ clearNextCursor: true })).toBe(true)
      expect(getResult().stateRef.current.page).toBe(2)
      expect(getResult().stateRef.current.nextCursor).toBeNull()
    })

    expect(getResult().page).toBe(2)
    expect(getResult().cursorStack).toEqual([null, 'cursor-p2'])
    expect(getResult().currentCursor).toBe('cursor-p2')
    expect(getResult().nextCursor).toBeNull()

    // Reset returns to page 1 and clears nextCursor
    act(() => {
      getResult().applyHeaders(
        { 'x-has-more': 'true', 'x-next-cursor': 'cursor-p3' },
        20,
        20
      )
      getResult().reset()
      expect(getResult().stateRef.current.page).toBe(1)
      expect(getResult().stateRef.current.cursorStack).toEqual([null])
      expect(getResult().stateRef.current.currentCursor).toBeNull()
      expect(getResult().stateRef.current.nextCursor).toBeNull()
    })

    expect(getResult().page).toBe(1)
    expect(getResult().cursorStack).toEqual([null])
    expect(getResult().currentCursor).toBeNull()
    expect(getResult().nextCursor).toBeNull()

    // Actions remain referentially stable across all state transitions
    expect(getResult().applyHeaders).toBe(initialActions.applyHeaders)
    expect(getResult().clearPageMeta).toBe(initialActions.clearPageMeta)
    expect(getResult().setHasMore).toBe(initialActions.setHasMore)
    expect(getResult().clearNextCursor).toBe(initialActions.clearNextCursor)
    expect(getResult().reset).toBe(initialActions.reset)
    expect(getResult().rewindPage).toBe(initialActions.rewindPage)
    expect(getResult().advancePage).toBe(initialActions.advancePage)

    unmount()
  })
})
