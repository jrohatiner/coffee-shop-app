import assert from 'node:assert/strict'
import React, { useRef, useState } from 'react'
import { act } from 'react-dom/test-utils'

const mockUseRouter = jest.fn()
jest.mock('next/router', () => ({
  useRouter: () => mockUseRouter(),
}))

const mockIo = jest.fn()
jest.mock('socket.io-client', () => ({
  io: () => mockIo(),
}))

import api from '../lib/api'
import { clearToasts, getToastsSnapshot } from '../components/ui/use-toast'
import { useFocusHandoff } from '../hooks/useFocusHandoff'
import type { ProductOut, UserOut } from '../types/api'
import { fireClick, render, TestElement, TestEvent } from './test-dom'
import {
  createDeferred,
  createMemoryStorage,
  createTestJwt,
  flushPromises,
} from './test-helpers'
import Orders from '../pages/orders'
import Users from '../pages/users'
import Inventory from '../pages/inventory'

if (!Object.getOwnPropertyDescriptor(TestElement.prototype, 'options')) {
  Object.defineProperty(TestElement.prototype, 'options', {
    get(this: TestElement) {
      return this.querySelectorAll('option')
    },
    configurable: true,
  })
}

interface TestControlElement extends TestElement {
  _selectValue?: string
  _inputValue?: string
  selected?: boolean
  value?: string
}

interface TestGlobal {
  localStorage?: ReturnType<typeof createMemoryStorage> | Storage
}

const testGlobal = globalThis as unknown as TestGlobal

interface MockGetConfig {
  params?: {
    status?: string
    limit?: number
    offset?: number
    cursor?: string
  }
}

if (!Object.getOwnPropertyDescriptor(TestElement.prototype, 'value')) {
  Object.defineProperty(TestElement.prototype, 'value', {
    get(this: TestControlElement): string {
      if (this.tagName === 'SELECT') {
        if ('_selectValue' in this && this._selectValue !== undefined) {
          return this._selectValue
        }
        const opts = this.querySelectorAll('option') as TestControlElement[]
        const selectedOpt = opts.find((o) => o.selected) ?? opts[0]
        return selectedOpt ? (selectedOpt.value ?? '') : ''
      }
      if ('_inputValue' in this && this._inputValue !== undefined) {
        return this._inputValue
      }
      return (
        this.getAttribute('value') ??
        (this.tagName === 'OPTION' ? this.textContent : '')
      )
    },
    set(this: TestControlElement, nextVal: unknown) {
      const str =
        nextVal === undefined || nextVal === null ? '' : String(nextVal)
      if (this.tagName === 'SELECT') {
        this._selectValue = str
        for (const opt of this.querySelectorAll(
          'option'
        ) as TestControlElement[]) {
          opt.selected = opt.value === str
        }
        return
      }
      this._inputValue = str
      this.setAttribute('value', str)
    },
    configurable: true,
  })
}

function fireChange(element: TestElement, value: string) {
  act(() => {
    ;(element as TestControlElement).value = value
    element.setAttribute('value', value)
    element.dispatchEvent(
      new TestEvent('change', { bubbles: true, cancelable: true })
    )
  })
}

function clickWithoutFocusing(element: TestElement) {
  act(() => {
    element.dispatchEvent(
      new TestEvent('click', { bubbles: true, cancelable: true })
    )
  })
}

describe('useFocusHandoff hook unit behavior', () => {
  afterEach(() => {
    clearToasts()
  })

  it('hands off focus to selector or fallback ref only when trigger held active focus and unmounts/disables', async () => {
    function Harness() {
      const [showTrigger, setShowTrigger] = useState(true)
      const [disableSecond, setDisableSecond] = useState(false)
      const triggerRef = useRef<HTMLButtonElement | null>(null)
      const secondRef = useRef<HTMLButtonElement | null>(null)
      const missingTabIndexHeadingRef = useRef<HTMLHeadingElement | null>(null)
      const validHeadingRef = useRef<HTMLHeadingElement | null>(null)
      const { handoffFocus } = useFocusHandoff()

      return (
        <div>
          <h2 ref={missingTabIndexHeadingRef}>Untabbable Heading</h2>
          <h2 id="valid-heading" ref={validHeadingRef} tabIndex={-1}>
            Valid Fallback Heading
          </h2>
          <input id="unrelated-input" />
          {showTrigger && (
            <button
              id="unmount-btn"
              ref={triggerRef}
              onClick={() => {
                handoffFocus(triggerRef, '#second-btn')
                setShowTrigger(false)
              }}
            >
              Unmount Me
            </button>
          )}
          <button
            id="second-btn"
            ref={secondRef}
            disabled={disableSecond}
            onClick={() => {
              handoffFocus(secondRef, [
                missingTabIndexHeadingRef,
                validHeadingRef,
              ])
              setDisableSecond(true)
            }}
          >
            Disable Me
          </button>
        </div>
      )
    }

    const { container, document, unmount } = render(<Harness />)
    try {
      const unrelatedInput = container.querySelector('#unrelated-input')!
      const unmountBtn = container.querySelector('#unmount-btn')!
      const secondBtn = container.querySelector('#second-btn')!
      const validHeading = container.querySelector('#valid-heading')!

      // Pointer / unfocused click while focus is on #unrelated-input must NOT steal focus
      unrelatedInput.focus()
      assert.equal(document.activeElement, unrelatedInput)
      clickWithoutFocusing(unmountBtn)
      assert.equal(container.querySelector('#unmount-btn'), null)
      assert.equal(document.activeElement, unrelatedInput)

      // Focused button becoming disabled skips heading lacking tabIndex and focuses valid tabIndex=-1 heading
      fireClick(secondBtn)
      assert.equal(secondBtn.disabled, true)
      assert.equal(document.activeElement, validHeading)
    } finally {
      unmount()
    }
  })

  it('does not steal focus if user moved focus to another connected element while async work was pending', async () => {
    const deferred = createDeferred<void>()

    function AsyncHarness() {
      const [removed, setRemoved] = useState(false)
      const btnRef = useRef<HTMLButtonElement | null>(null)
      const fallbackRef = useRef<HTMLButtonElement | null>(null)
      const { prepareFocusHandoff } = useFocusHandoff()

      const handleAsyncRemove = async () => {
        const handoff = prepareFocusHandoff(btnRef, fallbackRef)
        await deferred.promise
        setRemoved(true)
        handoff.commit()
      }

      return (
        <div>
          <input id="search-box" />
          {!removed && (
            <button id="async-remove" ref={btnRef} onClick={handleAsyncRemove}>
              Remove
            </button>
          )}
          <button id="fallback-btn" ref={fallbackRef}>
            Fallback
          </button>
        </div>
      )
    }

    const { container, document, unmount } = render(<AsyncHarness />)
    try {
      const removeBtn = container.querySelector('#async-remove')!
      const searchBox = container.querySelector('#search-box')!

      fireClick(removeBtn)
      assert.equal(document.activeElement, removeBtn)

      // User tabs into search box before async request finishes
      searchBox.focus()
      assert.equal(document.activeElement, searchBox)

      await act(async () => {
        deferred.resolve()
        await flushPromises()
      })

      assert.equal(container.querySelector('#async-remove'), null)
      assert.equal(document.activeElement, searchBox)
    } finally {
      unmount()
    }
  })
})

describe('Page-level focus handoff integration across Orders, Users, and Inventory', () => {
  const originalApiGet = api.get
  const originalApiPost = api.post
  const originalApiPut = api.put
  const originalApiDelete = api.delete
  const originalLocalStorage = testGlobal.localStorage

  const fakeRouter = {
    pathname: '/orders',
    push: () => Promise.resolve(true),
  }
  const fakeSocket = {
    on: () => {},
    disconnect: () => {},
  }

  beforeEach(() => {
    clearToasts()
    const storage = createMemoryStorage()
    storage.setItem('token', createTestJwt())
    testGlobal.localStorage = storage

    mockUseRouter.mockImplementation(() => fakeRouter)
    mockIo.mockImplementation(() => fakeSocket)
  })

  afterEach(() => {
    clearToasts()
    jest.clearAllMocks()
    api.get = originalApiGet
    api.post = originalApiPost
    api.put = originalApiPut
    api.delete = originalApiDelete
    testGlobal.localStorage = originalLocalStorage
  })

  it('Orders: moves focus from Cancel to sibling View button when cancelled row stays visible and preserves toast', async () => {
    const ordersData = [
      { id: 101, status: 'pending', created_at: '2026-11-18T10:00:00Z' },
      { id: 102, status: 'in_progress', created_at: '2026-11-18T10:05:00Z' },
    ]
    api.get = (async (url: string) => {
      if (url === '/orders/')
        return { data: ordersData, headers: { 'x-has-more': 'false' } }
      if (url === '/inventory/') return { data: [] satisfies ProductOut[] }
      throw new Error(`Unexpected GET ${url}`)
    }) as unknown as typeof api.get
    api.post = (async (url: string) => {
      assert.equal(url, '/orders/101/cancel')
      return { data: { id: 101, status: 'cancelled', items: [] } }
    }) as unknown as typeof api.post

    const { container, document, unmount } = render(<Orders />)
    try {
      await act(async () => {
        await flushPromises()
      })

      const cancel101 = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Cancel order #101')!
      const view101 = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'View order #101')!

      await act(async () => {
        fireClick(cancel101)
      })
      const confirmCancel101 = container
        .querySelector('dialog')!
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Cancel Order')!
      await act(async () => {
        fireClick(confirmCancel101)
        await flushPromises()
      })

      assert.equal(
        container
          .querySelectorAll('button')
          .find((b) => b.textContent === 'Cancel order #101'),
        undefined
      )
      assert.equal(document.activeElement, view101)
      assert.notEqual(document.activeElement, document.body)
      assert.ok(getToastsSnapshot().some((t) => t.title === 'Order cancelled'))
    } finally {
      unmount()
    }
  })

  it('Orders: moves focus to next row, previous row, or #orders-heading when statusFilter removes cancelled rows', async () => {
    let serverOrders = [
      { id: 101, status: 'pending', created_at: '2026-11-18T10:30:00Z' },
      { id: 102, status: 'pending', created_at: '2026-11-18T10:20:00Z' },
      { id: 103, status: 'pending', created_at: '2026-11-18T10:10:00Z' },
    ]

    api.get = (async (url: string, config?: MockGetConfig) => {
      if (url === '/orders/') {
        const status = config?.params?.status
        const filtered = status
          ? serverOrders.filter((o) => o.status === status)
          : serverOrders
        return { data: filtered, headers: { 'x-has-more': 'false' } }
      }
      if (url === '/inventory/') return { data: [] satisfies ProductOut[] }
      throw new Error(`Unexpected GET ${url}`)
    }) as unknown as typeof api.get

    api.post = (async (url: string) => {
      const match = url.match(/^\/orders\/(\d+)\/cancel$/)
      const id = Number(match![1])
      serverOrders = serverOrders.map((o) =>
        o.id === id ? { ...o, status: 'cancelled' } : o
      )
      return { data: { id, status: 'cancelled', items: [] } }
    }) as unknown as typeof api.post

    const { container, document, unmount } = render(<Orders />)
    try {
      await act(async () => {
        await flushPromises()
      })

      const statusFilter = container.querySelector('#orders-status-filter')!
      await act(async () => {
        fireChange(statusFilter, 'pending')
        await flushPromises()
      })

      // 1. Cancel first row (#101) -> focus moves to next row (#102)'s View button
      const cancel101 = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Cancel order #101')!
      await act(async () => {
        fireClick(cancel101)
      })
      await act(async () => {
        const confirmBtn = container
          .querySelector('dialog')!
          .querySelectorAll('button')
          .find((b) => b.textContent === 'Cancel Order')!
        fireClick(confirmBtn)
        await flushPromises()
      })
      const view102 = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'View order #102')!
      assert.equal(document.activeElement, view102)

      // 2. Cancel last remaining row (#103) -> focus moves to previous row (#102)'s View button
      const cancel103 = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Cancel order #103')!
      await act(async () => {
        fireClick(cancel103)
      })
      await act(async () => {
        const confirmBtn = container
          .querySelector('dialog')!
          .querySelectorAll('button')
          .find((b) => b.textContent === 'Cancel Order')!
        fireClick(confirmBtn)
        await flushPromises()
      })
      assert.equal(document.activeElement, view102)

      // 3. Cancel final remaining row (#102) -> focus moves to #orders-heading (tabIndex=-1)
      const cancel102 = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Cancel order #102')!
      await act(async () => {
        fireClick(cancel102)
      })
      await act(async () => {
        const confirmBtn = container
          .querySelector('dialog')!
          .querySelectorAll('button')
          .find((b) => b.textContent === 'Cancel Order')!
        fireClick(confirmBtn)
        await flushPromises()
      })
      const ordersHeading = container.querySelector('#orders-heading')!
      assert.equal(ordersHeading.getAttribute('tabindex'), '-1')
      assert.equal(document.activeElement, ordersHeading)
    } finally {
      unmount()
    }
  })

  it('Orders: preserves keyboard focus across OrderDetailModal Start -> Complete -> Close and Cancel -> Close', async () => {
    let serverOrders = [
      {
        id: 101,
        status: 'pending',
        created_at: '2026-11-18T10:00:00Z',
        items: [],
      },
      {
        id: 102,
        status: 'in_progress',
        created_at: '2026-11-18T10:05:00Z',
        items: [],
      },
    ]

    api.get = (async (url: string) => {
      if (url === '/orders/') {
        return { data: serverOrders, headers: { 'x-has-more': 'false' } }
      }
      const match = url.match(/^\/orders\/(\d+)$/)
      if (match) {
        const id = Number(match[1])
        return { data: serverOrders.find((o) => o.id === id) }
      }
      if (url === '/inventory/') return { data: [] satisfies ProductOut[] }
      throw new Error(`Unexpected GET ${url}`)
    }) as unknown as typeof api.get

    api.put = (async (
      url: string,
      _data?: unknown,
      config?: { params?: { status?: string } }
    ) => {
      const match = url.match(/^\/orders\/(\d+)$/)
      const id = Number(match![1])
      const nextStatus = config?.params?.status ?? 'in_progress'
      serverOrders = serverOrders.map((o) =>
        o.id === id ? { ...o, status: nextStatus } : o
      )
      return { data: serverOrders.find((o) => o.id === id) }
    }) as unknown as typeof api.put

    api.post = (async (url: string) => {
      const match = url.match(/^\/orders\/(\d+)\/cancel$/)
      const id = Number(match![1])
      serverOrders = serverOrders.map((o) =>
        o.id === id ? { ...o, status: 'cancelled' } : o
      )
      return { data: { id, status: 'cancelled', items: [] } }
    }) as unknown as typeof api.post

    const { container, document, unmount } = render(<Orders />)
    try {
      await act(async () => {
        await flushPromises()
      })

      // Open OrderDetailModal for pending order #101
      const view101 = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'View order #101')!
      await act(async () => {
        fireClick(view101)
        await flushPromises()
      })

      const dialog = container.querySelector('dialog')!
      const startBtn = dialog
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Start order #101')!
      await act(async () => {
        fireClick(startBtn)
        await flushPromises()
      })

      // Focus hands off from unmounted Start to Complete
      const completeBtn = dialog
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Complete order #101')!
      assert.equal(document.activeElement, completeBtn)

      // Complete -> focus hands off to Close
      await act(async () => {
        fireClick(completeBtn)
        await flushPromises()
      })
      const closeBtn = dialog
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Close')!
      assert.equal(document.activeElement, closeBtn)

      // Close modal -> focus returns to View order #101
      await act(async () => {
        fireClick(closeBtn)
        await flushPromises()
      })
      assert.equal(document.activeElement, view101)

      // Open OrderDetailModal for in_progress order #102 and Cancel -> focus hands off to Close
      const view102 = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'View order #102')!
      await act(async () => {
        fireClick(view102)
        await flushPromises()
      })

      const dialog102 = container.querySelector('dialog')!
      const cancelBtn = dialog102
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Cancel order #102')!
      await act(async () => {
        fireClick(cancelBtn)
        await flushPromises()
      })

      const closeBtn102 = dialog102
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Close')!
      assert.equal(document.activeElement, closeBtn102)
    } finally {
      unmount()
    }
  })

  it('Orders: restores focus to OrderDetailModal button on API failure and respects manual focus shift while in flight', async () => {
    const serverOrders = [
      {
        id: 101,
        status: 'pending',
        created_at: '2026-11-18T10:00:00Z',
        items: [],
      },
    ]
    let putGate = createDeferred<void>()
    let shouldFailPut = true

    api.get = (async (url: string) => {
      if (url === '/orders/') {
        return { data: serverOrders, headers: { 'x-has-more': 'false' } }
      }
      if (url === '/orders/101') {
        return { data: serverOrders[0] }
      }
      if (url === '/inventory/') return { data: [] satisfies ProductOut[] }
      throw new Error(`Unexpected GET ${url}`)
    }) as unknown as typeof api.get

    api.put = (async () => {
      await putGate.promise
      if (shouldFailPut) {
        throw new Error('Server error')
      }
      serverOrders[0] = { ...serverOrders[0], status: 'in_progress' }
      return { data: serverOrders[0] }
    }) as unknown as typeof api.put

    const { container, document, unmount } = render(<Orders />)
    try {
      await act(async () => {
        await flushPromises()
      })

      const view101 = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'View order #101')!
      await act(async () => {
        fireClick(view101)
        await flushPromises()
      })

      const dialog = container.querySelector('dialog')!
      const startBtn = dialog
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Start order #101')!
      const cancelBtn = dialog
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Cancel order #101')!
      const closeBtn = dialog
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Close')!

      // 1. Trigger Start -> Start gets aria-busy/disabled, Cancel is disabled without aria-busy
      await act(async () => {
        fireClick(startBtn)
      })
      assert.equal(startBtn.getAttribute('aria-busy'), 'true')
      assert.equal(startBtn.disabled, true)
      assert.equal(cancelBtn.disabled, true)
      assert.notEqual(cancelBtn.getAttribute('aria-busy'), 'true')

      // Simulate browser dropping focus to document.body while active button is disabled
      document.body.focus()
      assert.equal(document.activeElement, document.body)

      // Reject API call -> Start stays mounted and Button isLoading restores focus to Start
      await act(async () => {
        putGate.resolve()
        await flushPromises()
      })
      assert.equal(startBtn.disabled, false)
      assert.equal(document.activeElement, startBtn)

      // 2. Retry Start, manually move focus to Close while request is in flight -> focus stays on Close
      shouldFailPut = false
      putGate = createDeferred<void>()
      await act(async () => {
        fireClick(startBtn)
      })
      closeBtn.focus()
      assert.equal(document.activeElement, closeBtn)

      await act(async () => {
        putGate.resolve()
        await flushPromises()
      })
      assert.equal(document.activeElement, closeBtn)
    } finally {
      unmount()
    }
  })

  it('Orders: moves focus to next row, previous row, or #orders-heading when statusFilter removes viewed row via OrderDetailModal', async () => {
    let serverOrders = [
      {
        id: 101,
        status: 'pending',
        created_at: '2026-11-18T10:30:00Z',
        items: [],
      },
      {
        id: 102,
        status: 'pending',
        created_at: '2026-11-18T10:20:00Z',
        items: [],
      },
      {
        id: 103,
        status: 'pending',
        created_at: '2026-11-18T10:10:00Z',
        items: [],
      },
    ]

    api.get = (async (url: string, config?: MockGetConfig) => {
      if (url === '/orders/') {
        const status = config?.params?.status
        const filtered = status
          ? serverOrders.filter((o) => o.status === status)
          : serverOrders
        return { data: filtered, headers: { 'x-has-more': 'false' } }
      }
      const match = url.match(/^\/orders\/(\d+)$/)
      if (match) {
        const id = Number(match[1])
        return { data: serverOrders.find((o) => o.id === id) }
      }
      if (url === '/inventory/') return { data: [] satisfies ProductOut[] }
      throw new Error(`Unexpected GET ${url}`)
    }) as unknown as typeof api.get

    api.put = (async (
      url: string,
      _data?: unknown,
      config?: { params?: { status?: string } }
    ) => {
      const match = url.match(/^\/orders\/(\d+)$/)
      const id = Number(match![1])
      const nextStatus = config?.params?.status ?? 'in_progress'
      serverOrders = serverOrders.map((o) =>
        o.id === id ? { ...o, status: nextStatus } : o
      )
      return { data: serverOrders.find((o) => o.id === id) }
    }) as unknown as typeof api.put

    api.post = (async (url: string) => {
      const match = url.match(/^\/orders\/(\d+)\/cancel$/)
      const id = Number(match![1])
      serverOrders = serverOrders.map((o) =>
        o.id === id ? { ...o, status: 'cancelled' } : o
      )
      return { data: { id, status: 'cancelled', items: [] } }
    }) as unknown as typeof api.post

    const { container, document, unmount } = render(<Orders />)
    try {
      await act(async () => {
        await flushPromises()
      })

      const statusFilter = container.querySelector('#orders-status-filter')!
      await act(async () => {
        fireChange(statusFilter, 'pending')
        await flushPromises()
      })

      // 1. Start first row (#101) from modal -> modal unmounts, focus moves to next row (#102)'s View button
      const view101 = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'View order #101')!
      await act(async () => {
        fireClick(view101)
        await flushPromises()
      })
      const start101 = container
        .querySelector('dialog')!
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Start order #101')!
      await act(async () => {
        fireClick(start101)
        await flushPromises()
      })
      assert.equal(container.querySelector('dialog'), null)
      const view102 = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'View order #102')!
      assert.equal(document.activeElement, view102)

      // 2. Cancel last remaining row (#103) from modal -> modal unmounts, focus moves to previous row (#102)'s View button
      const view103 = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'View order #103')!
      await act(async () => {
        fireClick(view103)
        await flushPromises()
      })
      const cancel103 = container
        .querySelector('dialog')!
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Cancel order #103')!
      await act(async () => {
        fireClick(cancel103)
        await flushPromises()
      })
      assert.equal(container.querySelector('dialog'), null)
      assert.equal(document.activeElement, view102)

      // 3. Start final remaining row (#102) from modal -> modal unmounts, focus moves to #orders-heading
      await act(async () => {
        fireClick(view102)
        await flushPromises()
      })
      const start102 = container
        .querySelector('dialog')!
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Start order #102')!
      await act(async () => {
        fireClick(start102)
        await flushPromises()
      })
      assert.equal(container.querySelector('dialog'), null)
      const ordersHeading = container.querySelector('#orders-heading')!
      assert.equal(document.activeElement, ordersHeading)
    } finally {
      unmount()
    }
  })

  it('Orders: moves focus from Clear Filters to #orders-status-filter and handles pagination boundaries', async () => {
    let page2HasMore = false
    let page1HasMore = true

    api.get = (async (url: string, config?: MockGetConfig) => {
      if (url === '/orders/') {
        const cursor = config?.params?.cursor
        if (!cursor) {
          return {
            data: [
              {
                id: 101,
                status: 'pending',
                created_at: '2026-11-18T10:00:00Z',
              },
            ],
            headers: {
              'x-has-more': String(page1HasMore),
              ...(page1HasMore ? { 'x-next-cursor': 'cursor-page-2' } : {}),
            },
          }
        }
        return {
          data: [
            { id: 100, status: 'pending', created_at: '2026-11-18T09:00:00Z' },
          ],
          headers: {
            'x-has-more': String(page2HasMore),
            ...(page2HasMore ? { 'x-next-cursor': 'cursor-page-3' } : {}),
          },
        }
      }
      if (url === '/inventory/') return { data: [] satisfies ProductOut[] }
      throw new Error(`Unexpected GET ${url}`)
    }) as unknown as typeof api.get

    const { container, document, unmount } = render(<Orders />)
    try {
      await act(async () => {
        await flushPromises()
      })

      // Activate filter, then Clear Filters -> focus moves directly to #orders-status-filter
      const statusSelect = container.querySelector('#orders-status-filter')!
      await act(async () => {
        fireChange(statusSelect, 'pending')
        await flushPromises()
      })

      const clearBtn = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Clear Filters')!
      await act(async () => {
        fireClick(clearBtn)
        await flushPromises()
      })
      assert.equal(
        container
          .querySelectorAll('button')
          .find((b) => b.textContent === 'Clear Filters'),
        undefined
      )
      assert.equal(document.activeElement, statusSelect)

      // Pagination: Next from Page 1 onto middle Page 2 (page2HasMore = true) keeps focus on Next
      page2HasMore = true
      const nextBtn = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Next')!
      const prevBtn = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Previous')!

      await act(async () => {
        fireClick(nextBtn)
        await flushPromises()
      })
      assert.equal(nextBtn.disabled, false)
      assert.equal(document.activeElement, nextBtn)

      // Next from Page 2 onto final Page 3 (page2HasMore = false) disables Next and shifts focus to Previous
      page2HasMore = false
      await act(async () => {
        fireClick(nextBtn)
        await flushPromises()
      })
      assert.equal(nextBtn.disabled, true)
      assert.equal(prevBtn.disabled, false)
      assert.equal(document.activeElement, prevBtn)

      // Previous from Page 3 -> Page 2 keeps focus on Previous (still enabled)
      page2HasMore = true
      await act(async () => {
        fireClick(prevBtn)
        await flushPromises()
      })
      assert.equal(prevBtn.disabled, false)
      assert.equal(document.activeElement, prevBtn)

      // Previous from Page 2 -> Page 1 when Page 1 has more pages -> shifts focus to Next
      page1HasMore = true
      await act(async () => {
        fireClick(prevBtn)
        await flushPromises()
      })
      assert.equal(prevBtn.disabled, true)
      assert.equal(nextBtn.disabled, false)
      assert.equal(document.activeElement, nextBtn)

      // Step to Page 2, then return to Page 1 when hasMore becomes false -> falls back to #orders-heading
      page2HasMore = false
      await act(async () => {
        fireClick(nextBtn)
        await flushPromises()
      })
      assert.equal(document.activeElement, prevBtn)

      page1HasMore = false
      await act(async () => {
        fireClick(prevBtn)
        await flushPromises()
      })
      assert.equal(prevBtn.disabled, true)
      assert.equal(nextBtn.disabled, true)
      const ordersHeading = container.querySelector('#orders-heading')!
      assert.equal(document.activeElement, ordersHeading)
    } finally {
      unmount()
    }
  })

  it('Users: reconciles delete focus handoff in place without refetching and handles page-decrement reload', async () => {
    let usersList = [
      { id: 1, username: 'alice', is_manager: true },
      { id: 2, username: 'bob', is_manager: false },
      { id: 3, username: 'carol', is_manager: false },
    ]
    let deleteGate: ReturnType<typeof createDeferred<void>> | null = null
    let getCalls = 0

    api.get = (async (url: string, config?: MockGetConfig) => {
      assert.equal(url, '/users/')
      getCalls += 1
      const limit = config?.params?.limit ?? 20
      const offset = config?.params?.offset ?? 0
      const slice = usersList.slice(offset, offset + limit)
      const hasMore = offset + limit < usersList.length
      return {
        data: slice satisfies UserOut[],
        headers: { 'x-has-more': String(hasMore) },
      }
    }) as unknown as typeof api.get

    api.delete = (async (url: string) => {
      if (deleteGate) {
        await deleteGate.promise
      }
      const id = Number(url.split('/').pop())
      usersList = usersList.filter((u) => u.id !== id)
      return { data: { detail: 'User deleted' } }
    }) as unknown as typeof api.delete

    const { container, document, unmount } = render(<Users />)
    try {
      await act(async () => {
        await flushPromises()
      })
      assert.equal(getCalls, 1)

      // 1. Delete middle user (bob) with deferred delete -> focus waits until delete settles, then focuses carol's Delete with 0 GET /users refetches
      deleteGate = createDeferred<void>()
      const bobDelete = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete user bob')!

      fireClick(bobDelete)
      const confirmBobDelete = container
        .querySelector('dialog')!
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete User')!
      await act(async () => {
        fireClick(confirmBobDelete)
        await flushPromises()
      })
      // Delete has not resolved yet: dialog stays open with confirm disabled and focus hasn't prematurely jumped
      assert.equal(confirmBobDelete.disabled, true)
      assert.equal(document.activeElement, confirmBobDelete)

      await act(async () => {
        deleteGate!.resolve()
        deleteGate = null
        await flushPromises()
      })

      assert.equal(getCalls, 1)
      const carolDelete = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete user carol')!
      assert.equal(document.activeElement, carolDelete)

      // 2. Delete last deletable user (carol) -> alice is disabled (self/sole manager), so focus falls back to #existing-users-heading
      const aliceDelete = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete user alice')!
      assert.equal(aliceDelete.disabled, true)

      fireClick(carolDelete)
      const confirmCarolDelete = container
        .querySelector('dialog')!
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete User')!
      await act(async () => {
        fireClick(confirmCarolDelete)
        await flushPromises()
      })
      assert.equal(getCalls, 1)
      const heading = container.querySelector('#existing-users-heading')!
      assert.equal(heading.getAttribute('tabindex'), '-1')
      assert.equal(document.activeElement, heading)
    } finally {
      unmount()
    }
  })

  it('Inventory: moves focus across adjacent ProductRow Delete buttons and #products-heading for both delta and reload responses', async () => {
    let productsList = [
      { id: 1, name: 'Espresso', price: 3.0, stock: 10 },
      { id: 2, name: 'Latte', price: 4.5, stock: 20 },
      { id: 3, name: 'Mocha', price: 5.0, stock: 15 },
    ]
    let useDeltaResponse = true
    let reloadGate: ReturnType<typeof createDeferred<void>> | null = null

    api.get = (async (url: string) => {
      assert.equal(url, '/inventory/')
      if (reloadGate) {
        await reloadGate.promise
      }
      return { data: [...productsList] satisfies ProductOut[] }
    }) as unknown as typeof api.get

    api.delete = (async (url: string) => {
      const id = Number(url.split('/').pop())
      productsList = productsList.filter((p) => p.id !== id)
      return {
        data: useDeltaResponse ? { detail: 'Product deleted' } : {},
      }
    }) as unknown as typeof api.delete

    const { container, document, unmount } = render(<Inventory />)
    try {
      await act(async () => {
        await flushPromises()
      })

      // 1. Delete middle product (Latte) via authoritative delta response -> focuses Mocha's Delete
      const latteDelete = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete Latte')!
      fireClick(latteDelete)
      const confirmLatteDelete = container
        .querySelector('dialog')!
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete Product')!
      await act(async () => {
        fireClick(confirmLatteDelete)
        await flushPromises()
      })

      const mochaDelete = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete Mocha')!
      assert.equal(document.activeElement, mochaDelete)

      // 2. Delete last product (Mocha) via reload fallback -> awaits GET /inventory, then focuses Espresso's Delete
      useDeltaResponse = false
      reloadGate = createDeferred<void>()
      fireClick(mochaDelete)
      const confirmMochaDelete = container
        .querySelector('dialog')!
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete Product')!
      await act(async () => {
        fireClick(confirmMochaDelete)
        await flushPromises()
      })
      assert.equal(confirmMochaDelete.disabled, true)

      await act(async () => {
        reloadGate!.resolve()
        reloadGate = null
        await flushPromises()
      })
      const espressoDelete = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete Espresso')!
      assert.equal(document.activeElement, espressoDelete)

      // 3. Delete final product (Espresso) -> focuses #products-heading with tabIndex=-1
      useDeltaResponse = true
      fireClick(espressoDelete)
      const confirmEspressoDelete = container
        .querySelector('dialog')!
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete Product')!
      await act(async () => {
        fireClick(confirmEspressoDelete)
        await flushPromises()
      })
      const productsHeading = container.querySelector('#products-heading')!
      assert.equal(productsHeading.getAttribute('tabindex'), '-1')
      assert.equal(document.activeElement, productsHeading)
    } finally {
      unmount()
    }
  })
})
