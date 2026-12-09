import assert from 'node:assert/strict'
import React from 'react'
import { createRequire } from 'node:module'
import api from '../lib/api'
import Button from '../components/ui/Button'
import { clearToasts, getToastsSnapshot } from '../components/ui/use-toast'
import { clearAuthToken } from '../hooks/useAuth'
import { fireClick, render, TestEvent } from './test-dom'
import {
  createDeferred,
  createMemoryStorage,
  createTestJwt,
  flushPromises,
} from './test-helpers'
import Orders from '../pages/orders'
import Inventory from '../pages/inventory'
import Users from '../pages/users'

const requireModule = createRequire(__filename)
const { act } = requireModule('react-dom/test-utils')
const routerModule = requireModule('next/router')
const socketIoModule = requireModule('socket.io-client')

describe('Button visual variants', () => {
  it('defaults to secondary and applies distinct primary and WCAG-compliant destructive classes', () => {
    const { container, unmount } = render(
      <div>
        <Button>Default</Button>
        <Button variant="primary">Primary</Button>
        <Button variant="destructive">Destructive</Button>
      </div>
    )
    try {
      const [defaultBtn, primaryBtn, destructiveBtn] =
        container.querySelectorAll('button')

      assert.equal(defaultBtn.getAttribute('data-variant'), 'secondary')
      assert.match(defaultBtn.className, /\bbg-surface-card\b/)
      assert.match(defaultBtn.className, /\btext-ink-primary\b/)

      assert.equal(primaryBtn.getAttribute('data-variant'), 'primary')
      assert.match(primaryBtn.className, /\bbg-blue-700\b/)
      assert.match(primaryBtn.className, /\btext-white\b/)

      assert.equal(destructiveBtn.getAttribute('data-variant'), 'destructive')
      assert.match(destructiveBtn.className, /\bborder-red-700\b/)
      assert.match(destructiveBtn.className, /\bbg-red-50\b/)
      assert.match(destructiveBtn.className, /\btext-red-900\b/)
    } finally {
      unmount()
    }
  })
})

describe('Confirmation modals, button variants, and Users deletion/401 guards', () => {
  type TestGlobal = {
    localStorage?: ReturnType<typeof createMemoryStorage> | Storage
  }
  const testGlobal = globalThis as unknown as TestGlobal
  let originalUseRouter: unknown
  let originalIo: unknown
  const originalApiGet = api.get
  const originalApiPost = api.post
  const originalApiDelete = api.delete
  const originalLocalStorage = testGlobal.localStorage
  const originalLocalStorage = (
    globalThis as unknown as { localStorage?: Storage }
  ).localStorage
  let originalUseRouter: typeof routerModule.useRouter
  let originalIo: typeof socketIoModule.io
  const originalApiGet = api.get
  const originalApiPost = api.post
  const originalApiDelete = api.delete
  const globalWithStorage = globalThis as unknown as {
    localStorage?: ReturnType<typeof createMemoryStorage>
  }
  const originalLocalStorage = globalWithStorage.localStorage
  const originalLocalStorage = (globalThis as Record<string, unknown>)
    .localStorage

  let pushedRoutes: string[] = []
  const fakeRouter = {
    pathname: '/users',
    push: (url: string) => {
      pushedRoutes.push(url)
      return Promise.resolve(true)
    },
  }
  const fakeSocket = {
    on: () => {},
    disconnect: () => {},
  }

  beforeEach(() => {
    clearToasts()
    pushedRoutes = []
    originalUseRouter = routerModule.useRouter
    originalIo = socketIoModule.io
    const storage = createMemoryStorage()
    storage.setItem('token', makeValidJwt('alice', true, 1))
    testGlobal.localStorage = storage
    globalWithStorage.localStorage = storage
    ;(globalThis as unknown as { localStorage?: Storage }).localStorage =
      storage as unknown as Storage
    ;(globalThis as Record<string, unknown>).localStorage = storage
    storage.setItem(
      'token',
      createTestJwt({ sub: 'alice', is_manager: true, user_id: 1 })
    )
    ;(globalThis as any).localStorage = storage

    routerModule.useRouter = () => fakeRouter
    socketIoModule.io = () => fakeSocket
  })

  afterEach(() => {
    clearAuthToken()
    clearToasts()
    routerModule.useRouter = originalUseRouter
    socketIoModule.io = originalIo
    api.get = originalApiGet
    api.post = originalApiPost
    api.delete = originalApiDelete
    testGlobal.localStorage = originalLocalStorage
    globalWithStorage.localStorage = originalLocalStorage
    ;(globalThis as unknown as { localStorage?: Storage }).localStorage =
      originalLocalStorage
    ;(globalThis as Record<string, unknown>).localStorage = originalLocalStorage
  })

  it('Orders: Cancel uses destructive variant, opens modal with safe button focused first, sends no request before confirm, and disables confirm while pending', async () => {
    let cancelCalls = 0
    const cancelGate = createDeferred<{ data: unknown }>()
    api.get = (async (url: string) => {
      if (url === '/orders/' || url === '/orders') {
    const cancelGate = createDeferred<{
      data: { id: number; status: string; items?: unknown[] }
    }>()
    const cancelGate = createDeferred<{ data: unknown }>()
    api.get = (async (url: string) => {
      if (url === '/orders' || url === '/orders/') {
        return {
          data: [
            { id: 42, status: 'pending', created_at: '2026-11-18T10:00:00Z' },
          ],
          headers: { 'x-has-more': 'false' },
        }
      }
      if (url === '/inventory/' || url === '/inventory') return { data: [] }
      if (url === '/inventory' || url === '/inventory/') return { data: [] }
      throw new Error(`Unexpected GET ${url}`)
    }) as unknown as typeof api.get
    api.post = (async (url: string) => {
      assert.equal(url, '/orders/42/cancel')
      cancelCalls += 1
      return cancelGate.promise
    }) as unknown as typeof api.post

    const { container, document, unmount } = render(<Orders />)
    try {
      await act(async () => {
        await flushPromises()
      })

      const createBtn = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Create Order')!
      const viewBtn = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'View order #42')!
      const cancelBtn = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Cancel order #42')!

      assert.equal(createBtn.getAttribute('data-variant'), 'primary')
      assert.equal(viewBtn.getAttribute('data-variant'), 'secondary')
      assert.equal(cancelBtn.getAttribute('data-variant'), 'destructive')

      // Click Cancel -> opens modal, sends 0 API requests, focuses safe button first
      fireClick(cancelBtn)
      assert.equal(cancelCalls, 0)

      const dialog = container.querySelector('dialog')!
      assert.ok(dialog, 'Expected confirmation dialog to open')
      assert.match(dialog.textContent, /Order #42/i)
      assert.match(dialog.textContent, /restocked/i)

      const keepBtn = dialog
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Keep Order')!
      assert.equal(document.activeElement, keepBtn)

      // Dismiss via safe button -> closes modal, restores focus to Cancel button, still 0 API calls
      fireClick(keepBtn)
      assert.equal(container.querySelector('dialog'), null)
      assert.equal(document.activeElement, cancelBtn)
      assert.equal(cancelCalls, 0)

      // Reopen and dismiss via backdrop click -> restores focus to Cancel button
      fireClick(cancelBtn)
      const dialog2 = container.querySelector('dialog')!
      act(() => {
        dialog2.dispatchEvent(
          new TestEvent('click', { bubbles: true, cancelable: true })
        )
      })
      assert.equal(container.querySelector('dialog'), null)
      assert.equal(document.activeElement, cancelBtn)
      assert.equal(cancelCalls, 0)

      // Reopen and confirm -> disables confirm button while request runs and executes once
      fireClick(cancelBtn)
      const dialog3 = container.querySelector('dialog')!
      const confirmBtn = dialog3
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Cancel Order')!
      assert.equal(confirmBtn.getAttribute('data-variant'), 'destructive')

      fireClick(confirmBtn)
      assert.equal(cancelCalls, 1)
      assert.equal(confirmBtn.disabled, true)

      // Second click while pending is ignored
      fireClick(confirmBtn)
      assert.equal(cancelCalls, 1)

      await act(async () => {
        cancelGate.resolve({
          data: { id: 42, status: 'cancelled', items: [] },
        })
        await flushPromises()
      })

      assert.equal(container.querySelector('dialog'), null)
      assert.ok(getToastsSnapshot().some((t) => t.title === 'Order cancelled'))
    } finally {
      unmount()
    }
  })

  it('Inventory: Add/Save use primary, Delete uses destructive and gates DELETE behind modal confirmation', async () => {
    let deleteCalls = 0
    api.get = (async () => ({
      data: [{ id: 7, name: 'Flat White', price: 4.5, stock: 12 }],
    })) as unknown as typeof api.get
    api.delete = (async (url: string) => {
      assert.equal(url, '/inventory/7')
      deleteCalls += 1
      return { data: { detail: 'Product deleted' } }
    }) as unknown as typeof api.delete

    const { container, document, unmount } = render(<Inventory />)
    try {
      await act(async () => {
        await flushPromises()
      })

      const addBtn = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Add Product')!
      const saveBtn = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Save Flat White')!
      const deleteBtn = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete Flat White')!

      assert.equal(addBtn.getAttribute('data-variant'), 'primary')
      assert.equal(saveBtn.getAttribute('data-variant'), 'primary')
      assert.equal(deleteBtn.getAttribute('data-variant'), 'destructive')

      fireClick(deleteBtn)
      assert.equal(deleteCalls, 0)

      const dialog = container.querySelector('dialog')!
      assert.ok(dialog)
      assert.match(dialog.textContent, /Flat White/)

      const keepBtn = dialog
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Keep Product')!
      assert.equal(document.activeElement, keepBtn)

      // Confirm deletion
      const confirmBtn = dialog
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete Product')!
      await act(async () => {
        fireClick(confirmBtn)
        await flushPromises()
      })

      assert.equal(deleteCalls, 1)
      assert.equal(container.querySelector('dialog'), null)
      assert.ok(getToastsSnapshot().some((t) => t.title === 'Product deleted'))
    } finally {
      unmount()
    }
  })

  it('Users: disables Delete for signed-in manager and sole remaining manager, gates valid deletes behind modal', async () => {
    let deleteCalls = 0
    api.get = (async () => ({
      data: [
        { id: 1, username: 'alice', is_manager: true },
        { id: 2, username: 'bob', is_manager: false },
      ],
    })) as unknown as typeof api.get
    api.delete = (async (url: string) => {
      assert.equal(url, '/users/2')
      deleteCalls += 1
      return { data: { detail: 'User deleted' } }
    }) as unknown as typeof api.delete

    const { container, unmount } = render(<Users />)
    try {
      await act(async () => {
        await flushPromises()
      })

      const createUserBtn = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Create User')!
      const aliceDelete = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete user alice')!
      const bobDelete = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete user bob')!

      assert.equal(createUserBtn.getAttribute('data-variant'), 'primary')
      assert.equal(aliceDelete.getAttribute('data-variant'), 'destructive')
      assert.equal(bobDelete.getAttribute('data-variant'), 'destructive')
      assert.equal(aliceDelete.disabled, true)
      assert.equal(bobDelete.disabled, false)

      // Clicking disabled self-delete button opens no modal and sends no API call
      fireClick(aliceDelete)
      assert.equal(container.querySelector('dialog'), null)
      assert.equal(deleteCalls, 0)

      // Clicking enabled delete opens confirmation modal without sending API call
      fireClick(bobDelete)
      assert.equal(deleteCalls, 0)
      const dialog = container.querySelector('dialog')!
      assert.ok(dialog)
      assert.match(dialog.textContent, /bob/)

      const confirmBtn = dialog
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete User')!
      await act(async () => {
        fireClick(confirmBtn)
        await flushPromises()
      })

      assert.equal(deleteCalls, 1)
    } finally {
      unmount()
    }
  })

  it('Users: disables Delete for the sole remaining manager even if their ID differs from the JWT subject', async () => {
    testGlobal.localStorage?.setItem(
    globalWithStorage.localStorage?.setItem(
    ;(globalThis as unknown as { localStorage: Storage }).localStorage.setItem(
    ;((globalThis as Record<string, unknown>).localStorage as Storage).setItem(
      'token',
      createTestJwt({ sub: 'other-admin', is_manager: true, user_id: 99 })
    )
    api.get = (async () => ({
      data: [
        { id: 1, username: 'sole-manager', is_manager: true },
        { id: 2, username: 'barista', is_manager: false },
      ],
    })) as unknown as typeof api.get

    const { container, unmount } = render(<Users />)
    try {
      await act(async () => {
        await flushPromises()
      })

      const soleManagerDelete = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete user sole-manager')!
      const baristaDelete = container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete user barista')!

      assert.equal(soleManagerDelete.disabled, true)
      assert.equal(baristaDelete.disabled, false)
    } finally {
      unmount()
    }
  })

  it('Users: clears stored token, redirects to /login, and displays error detail on HTTP 401', async () => {
    api.get = (async () => {
      throw {
        response: {
          status: 401,
          data: { detail: 'Could not validate credentials' },
        },
      }
    }) as unknown as typeof api.get

    const { unmount } = render(<Users />)
    try {
      await act(async () => {
        await flushPromises()
      })

      assert.equal(testGlobal.localStorage?.getItem('token'), null)
      assert.equal(globalWithStorage.localStorage?.getItem('token'), null)
      assert.equal(
        (
          globalThis as unknown as { localStorage: Storage }
        ).localStorage.getItem('token'),
          (globalThis as Record<string, unknown>).localStorage as Storage
        ).getItem('token'),
        null
      )
      assert.ok(pushedRoutes.includes('/login'))
      const toasts = getToastsSnapshot()
      assert.ok(
        toasts.some(
          (t) =>
            t.variant === 'destructive' &&
            t.description === 'Could not validate credentials'
        )
      )
    } finally {
      unmount()
    }
  })
})
