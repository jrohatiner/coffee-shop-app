import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import type { Socket } from 'socket.io-client'
import {
  LOCAL_SOCKET_ECHO_TTL_MS,
  LocalEchoSuppression,
  shouldTrackLocalEcho,
  useLocalEchoSuppression,
} from '../hooks/useLocalEchoSuppression'
import { detachSocketListener } from '../hooks/useSocket'

;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

function mountEchoHook(ttlMs?: number) {
  let latest!: LocalEchoSuppression
  function Harness() {
    latest = useLocalEchoSuppression(ttlMs)
    return null
  }
  let renderer!: TestRenderer.ReactTestRenderer
  act(() => {
    renderer = TestRenderer.create(<Harness />)
  })
  return {
    get echo() {
      return latest
    },
    unmount: () => {
      act(() => {
        renderer.unmount()
      })
    },
  }
}

describe('shouldTrackLocalEcho', () => {
  it('returns true when socket is missing, disconnected, or lacks an id', () => {
    expect(LOCAL_SOCKET_ECHO_TTL_MS).toBe(1500)
    expect(shouldTrackLocalEcho(null)).toBe(true)
    expect(shouldTrackLocalEcho(undefined)).toBe(true)
    expect(shouldTrackLocalEcho({ connected: false, id: 'sid-1' })).toBe(true)
    expect(shouldTrackLocalEcho({ connected: true, id: undefined })).toBe(true)
    expect(shouldTrackLocalEcho({ connected: true, id: '' })).toBe(true)
    expect(shouldTrackLocalEcho({ connected: true, id: null })).toBe(true)
  })

  it('returns false when socket is connected with a non-empty id', () => {
    expect(shouldTrackLocalEcho({ connected: true, id: 'sid-123' })).toBe(false)
  })
})

describe('useLocalEchoSuppression', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('supports FIFO reserve, in-flight consume, arm, disarm, armImmediate, and TTL expiry', () => {
    const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout')
    const { echo, unmount } = mountEchoHook()
    const createQueue = echo.queue('new_order')
    const stockQueue = echo.queue('stock_update')

    // Channels are independent and referentially stable
    expect(echo.queue('new_order')).toBe(createQueue)
    expect(createQueue.consume()).toBe(false)

    // In-flight consume before arm prevents arm from scheduling a timer
    const inFlightToken = createQueue.reserve()
    expect(createQueue.consume()).toBe(true)
    expect(createQueue.consume()).toBe(false)
    createQueue.arm(inFlightToken)
    expect(jest.getTimerCount()).toBe(0)

    // Reserve -> arm -> consume before TTL clears timer
    const armedToken = createQueue.reserve()
    createQueue.arm(armedToken)
    expect(jest.getTimerCount()).toBe(1)
    expect(createQueue.consume()).toBe(true)
    expect(clearTimeoutSpy).toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
    expect(createQueue.consume()).toBe(false)

    // Reserve -> arm -> expires after LOCAL_SOCKET_ECHO_TTL_MS
    const expiringToken = createQueue.reserve()
    createQueue.arm(expiringToken)
    jest.advanceTimersByTime(LOCAL_SOCKET_ECHO_TTL_MS - 1)
    expect(jest.getTimerCount()).toBe(1)
    jest.advanceTimersByTime(1)
    expect(jest.getTimerCount()).toBe(0)
    expect(createQueue.consume()).toBe(false)

    // Reserve -> disarm (both before and after arm)
    const disarmedBeforeArm = stockQueue.reserve()
    stockQueue.disarm(disarmedBeforeArm)
    expect(stockQueue.consume()).toBe(false)

    const disarmedAfterArm = stockQueue.reserve()
    stockQueue.arm(disarmedAfterArm)
    expect(jest.getTimerCount()).toBe(1)
    stockQueue.disarm(disarmedAfterArm)
    expect(jest.getTimerCount()).toBe(0)
    expect(stockQueue.consume()).toBe(false)

    // armImmediate arms an expiry timer immediately and is consumable before TTL
    stockQueue.armImmediate()
    expect(jest.getTimerCount()).toBe(1)
    expect(stockQueue.consume()).toBe(true)
    expect(jest.getTimerCount()).toBe(0)

    // armImmediate expires after TTL if not consumed
    stockQueue.armImmediate()
    expect(jest.getTimerCount()).toBe(1)
    jest.advanceTimersByTime(LOCAL_SOCKET_ECHO_TTL_MS)
    expect(stockQueue.consume()).toBe(false)

    unmount()
  })

  it('calls unref on Node timers when arming expiry timers', () => {
    const unrefMock = jest.fn()
    const realSetTimeout = global.setTimeout
    jest.spyOn(global, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number
    ) => {
      const handle = realSetTimeout(fn, ms)
      ;(handle as unknown as { unref?: () => void }).unref = unrefMock
      return handle
    }) as typeof setTimeout)

    const { echo, unmount } = mountEchoHook()
    const stockQueue = echo.queue('stock_update')
    const cancelMap = echo.keyed<number>('order_cancelled')

    stockQueue.armImmediate()
    cancelMap.reserve(42)
    cancelMap.arm(42)

    expect(unrefMock).toHaveBeenCalledTimes(2)
    unmount()
  })

  it('supports keyed map reserve, arm, disarm, expiry, exact id match, and missing-id fallback', () => {
    const { echo, unmount } = mountEchoHook()
    const cancelMap = echo.keyed<number>('order_cancelled')
    expect(echo.keyed<number>('order_cancelled')).toBe(cancelMap)

    // Empty map returns false for both keyed and fallback consume
    expect(cancelMap.consume(10)).toBe(false)
    expect(cancelMap.consume()).toBe(false)

    // Reserve -> in-flight consume -> subsequent arm is a no-op
    cancelMap.reserve(10)
    expect(cancelMap.consume(10)).toBe(true)
    cancelMap.arm(10)
    expect(jest.getTimerCount()).toBe(0)

    // Exact id mismatch does not consume another pending id
    cancelMap.reserve(11)
    cancelMap.arm(11)
    cancelMap.reserve(12)
    cancelMap.arm(12)
    expect(jest.getTimerCount()).toBe(2)
    expect(cancelMap.consume(999)).toBe(false)
    expect(jest.getTimerCount()).toBe(2)

    // Missing id falls back to the first pending entry in insertion order
    expect(cancelMap.consume(undefined)).toBe(true)
    expect(jest.getTimerCount()).toBe(1)
    expect(cancelMap.consume(11)).toBe(false)
    expect(cancelMap.consume(12)).toBe(true)
    expect(jest.getTimerCount()).toBe(0)

    // Disarm clears timer and removes entry
    cancelMap.reserve(13)
    cancelMap.arm(13)
    expect(jest.getTimerCount()).toBe(1)
    cancelMap.disarm(13)
    expect(jest.getTimerCount()).toBe(0)
    expect(cancelMap.consume(13)).toBe(false)

    // Expiry removes entry after LOCAL_SOCKET_ECHO_TTL_MS
    cancelMap.reserve(14)
    cancelMap.arm(14)
    jest.advanceTimersByTime(LOCAL_SOCKET_ECHO_TTL_MS)
    expect(cancelMap.consume(14)).toBe(false)

    unmount()
  })

  it('clears all pending FIFO and keyed timers on unmount and ignores post-unmount arming', () => {
    const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout')
    const { echo, unmount } = mountEchoHook()
    const createQueue = echo.queue('new_order')
    const stockQueue = echo.queue('stock_update')
    const cancelMap = echo.keyed<number>('order_cancelled')

    const t1 = createQueue.reserve()
    createQueue.arm(t1)
    const t2 = stockQueue.reserve()
    stockQueue.arm(t2)
    cancelMap.reserve(55)
    cancelMap.arm(55)

    expect(jest.getTimerCount()).toBe(3)

    unmount()

    expect(clearTimeoutSpy).toHaveBeenCalledTimes(3)
    expect(jest.getTimerCount()).toBe(0)

    // Late promise resolution after unmount should not leak new timers
    const lateToken = createQueue.reserve()
    createQueue.arm(lateToken)
    stockQueue.armImmediate()
    cancelMap.reserve(56)
    cancelMap.arm(56)
    expect(jest.getTimerCount()).toBe(0)
  })
})

describe('detachSocketListener', () => {
  it('prefers socket.off when available', () => {
    const off = jest.fn()
    const removeListener = jest.fn()
    const handler = jest.fn()
    const socket = { off, removeListener } as unknown as Socket

    detachSocketListener(socket, 'new_order', handler)

    expect(off).toHaveBeenCalledTimes(1)
    expect(off).toHaveBeenCalledWith('new_order', handler)
    expect(removeListener).not.toHaveBeenCalled()
  })

  it('falls back to socket.removeListener when socket.off is unavailable', () => {
    const removeListener = jest.fn()
    const handler = jest.fn()
    const socket = { removeListener } as unknown as Socket

    detachSocketListener(socket, 'stock_update', handler)

    expect(removeListener).toHaveBeenCalledTimes(1)
    expect(removeListener).toHaveBeenCalledWith('stock_update', handler)
  })

  it('detaches listeners from manager-like emitter objects', () => {
    const off = jest.fn()
    const removeListener = jest.fn()
    const handler = jest.fn()
    const managerWithOff = { on: jest.fn(), off, removeListener }

    detachSocketListener(managerWithOff, 'reconnect_attempt', handler)

    expect(off).toHaveBeenCalledTimes(1)
    expect(off).toHaveBeenCalledWith('reconnect_attempt', handler)
    expect(removeListener).not.toHaveBeenCalled()

    const fallbackRemoveListener = jest.fn()
    const managerWithRemoveListener = {
      on: jest.fn(),
      removeListener: fallbackRemoveListener,
    }

    detachSocketListener(managerWithRemoveListener, 'reconnect_failed', handler)

    expect(fallbackRemoveListener).toHaveBeenCalledTimes(1)
    expect(fallbackRemoveListener).toHaveBeenCalledWith(
      'reconnect_failed',
      handler
    )
  })

  it('safely no-ops for null, undefined, or sockets without detach methods', () => {
    const handler = jest.fn()
    expect(() => detachSocketListener(null, 'new_order', handler)).not.toThrow()
    expect(() =>
      detachSocketListener(undefined, 'new_order', handler)
    ).not.toThrow()
    expect(() =>
      detachSocketListener({} as Socket, 'new_order', handler)
    ).not.toThrow()
  })
})
