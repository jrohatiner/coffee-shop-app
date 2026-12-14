import assert from 'node:assert/strict'
import React from 'react'
import TestRenderer, { act, ReactTestInstance } from 'react-test-renderer'

const mockUseRouter = jest.fn()
jest.mock('next/router', () => ({
  useRouter: () => mockUseRouter(),
}))

const mockIo = jest.fn()
jest.mock('socket.io-client', () => ({
  io: (...args: unknown[]) => mockIo(...args),
}))

let onTwMergeCall: (() => void) | null = null
jest.mock('tailwind-merge', () => {
  const actual =
    jest.requireActual<typeof import('tailwind-merge')>('tailwind-merge')
  return {
    __esModule: true,
    ...actual,
    twMerge: (...args: Parameters<typeof actual.twMerge>) => {
      onTwMergeCall?.()
      return actual.twMerge(...args)
    },
  }
})

let onJsxElement: ((type: unknown) => void) | null = null
jest.mock('react/jsx-runtime', () => {
  const actual =
    jest.requireActual<typeof import('react/jsx-runtime')>('react/jsx-runtime')
  return {
    ...actual,
    jsx: (type: unknown, ...rest: unknown[]) => {
      onJsxElement?.(type)
      return (actual.jsx as (...a: unknown[]) => unknown)(type, ...rest)
    },
    jsxs: (type: unknown, ...rest: unknown[]) => {
      onJsxElement?.(type)
      return (actual.jsxs as (...a: unknown[]) => unknown)(type, ...rest)
    },
  }
})

import api from '../lib/api'
import { clearToasts } from '../components/ui/use-toast'
import { fireClick, render } from './test-dom'
import {
  createMemoryStorage,
  createTestJwt,
  flushPromises,
  getText,
} from './test-helpers'
import Inventory, { ProductRow, ReadOnlyProductRow } from '../pages/inventory'
import Orders, {
  OrderCreator,
  ProductOrderRow,
  ProductPickerRow,
} from '../pages/orders'

type SocketHandler = (...args: unknown[]) => void

function makeCatalog(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    id: idx + 1,
    name: `Drink #${idx + 1}`,
    price: Number((3 + (idx % 10) * 0.25).toFixed(2)),
    stock: 20 + (idx % 30),
  }))
}

function findButtonByLabel(
  root: ReactTestInstance,
  label: string
): ReactTestInstance {
  const btn = root.findAllByType('button').find((b) => {
    const directText = b.children
      .filter((c): c is string => typeof c === 'string')
      .join('')
      .trim()
    return directText === label
  })
  assert.ok(btn, `Expected button "${label}"`)
  return btn
}

describe('Catalog virtualization, pagination, and state isolation at 500 products', () => {
  const originalApiGet = api.get
  const originalApiPost = api.post
  const originalApiPut = api.put
  const originalApiDelete = api.delete
  let originalLocalStorage: unknown
  let socketListeners: Record<string, SocketHandler[]> = {}

  beforeEach(() => {
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    originalLocalStorage = (globalThis as Record<string, unknown>).localStorage

    socketListeners = {}
    mockUseRouter.mockImplementation(() => ({
      pathname: '/inventory',
      query: {},
      push: () => Promise.resolve(true),
    }))
    mockIo.mockImplementation(() => ({
      on: (event: string, cb: SocketHandler) => {
        socketListeners[event] = socketListeners[event] || []
        socketListeners[event].push(cb)
      },
      disconnect: () => {},
    }))

    clearToasts()
    const storage = createMemoryStorage()
    storage.setItem('token', createTestJwt({ is_manager: true }))
    ;(globalThis as Record<string, unknown>).localStorage = storage
  })

  afterEach(() => {
    api.get = originalApiGet
    api.post = originalApiPost
    api.put = originalApiPut
    api.delete = originalApiDelete
    mockUseRouter.mockReset()
    mockIo.mockReset()
    onTwMergeCall = null
    onJsxElement = null
    ;(globalThis as Record<string, unknown>).localStorage = originalLocalStorage
    clearToasts()
  })

  it('mounts ProductRow with exactly 8 twMerge calls instead of 16', async () => {
    let twMergeCalls = 0
    onTwMergeCall = () => {
      twMergeCalls += 1
    }

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <ProductRow
            product={{ id: 1, name: 'Espresso', price: 3.5, stock: 25 }}
            onSave={() => {}}
            onDelete={() => {}}
          />
        )
        await flushPromises()
      })

      // 3 Input controls (2 twMerge calls each: input + label) + 2 Button controls (1 twMerge call each) = 8 total
      assert.equal(twMergeCalls, 8)
    } finally {
      onTwMergeCall = null
      renderer?.unmount()
    }
  })

  it('paginates 500 inventory products to 20 ProductRow fieldsets, preserves unsaved drafts across pages, and refreshes clean fields on stock_update', async () => {
    const catalog = makeCatalog(500)
    api.get = (async (
      url: string,
      config?: { params?: { limit?: number; offset?: number; cursor?: string } }
    ) => {
      assert.ok(url === '/inventory' || url === '/inventory/')
      const limit = config?.params?.limit ?? 20
      const offset = config?.params?.cursor
        ? Number(config.params.cursor)
        : (config?.params?.offset ?? 0)
      const hasMore = offset + limit < catalog.length
      return {
        data: catalog.slice(offset, offset + limit),
        headers: {
          'x-has-more': String(hasMore),
          ...(hasMore ? { 'x-next-cursor': String(offset + limit) } : {}),
        },
      }
    }) as typeof api.get

    const RowType =
      (ProductRow as unknown as { type?: React.ElementType }).type ?? ProductRow

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Inventory />)
        await flushPromises()
      })

      const fieldsetsPage1 = renderer.root.findAllByType('fieldset')
      assert.equal(fieldsetsPage1.length, 20)
      assert.equal(renderer.root.findAllByType(RowType).length, 20)

      const prevBtn = findButtonByLabel(renderer.root, 'Previous')
      const nextBtn = findButtonByLabel(renderer.root, 'Next')
      assert.equal(prevBtn.props.disabled, true)
      assert.equal(nextBtn.props.disabled, false)

      // Edit Drink #1 Name (dirty) while leaving Stock clean (20)
      const firstRowInputs = renderer.root
        .findAllByType(RowType)[0]
        .findAllByType('input')
      assert.equal(firstRowInputs[0].props.value, 'Drink #1')
      assert.equal(firstRowInputs[2].props.value, '20')

      await act(async () => {
        firstRowInputs[0].props.onChange({
          target: { value: 'Reserve Espresso Draft' },
        })
      })

      // Navigate to Page 2 (items 21..40)
      await act(async () => {
        nextBtn.props.onClick()
        await flushPromises()
      })

      const rowsPage2 = renderer.root.findAllByType(RowType)
      assert.equal(rowsPage2.length, 20)
      assert.equal(rowsPage2[0].props.product.id, 21)
      assert.equal(rowsPage2[19].props.product.id, 40)
      assert.equal(
        findButtonByLabel(renderer.root, 'Previous').props.disabled,
        false
      )

      // Edit Drink #21 Price on Page 2
      await act(async () => {
        rowsPage2[0]
          .findAllByType('input')[1]
          .props.onChange({ target: { value: '6.75' } })
      })

      // Live stock_update arrives for Drink #1 (off-page) and Drink #21 (on-page)
      catalog[0] = { ...catalog[0], stock: 11 }
      catalog[20] = { ...catalog[20], stock: 7 }
      await act(async () => {
        for (const cb of socketListeners['stock_update'] || []) {
          cb({
            updated: [
              { id: 1, name: 'Drink #1', price: 3, stock: 11 },
              { id: 21, name: 'Drink #21', price: 3, stock: 7 },
            ],
            deleted_ids: [],
          })
        }
        await flushPromises()
      })

      // On Page 2, Drink #21 kept its unsaved Price draft ('6.75') while its clean Stock refreshed to '7'
      const updatedRow21Inputs = renderer.root
        .findAllByType(RowType)[0]
        .findAllByType('input')
      assert.equal(updatedRow21Inputs[1].props.value, '6.75')
      assert.equal(updatedRow21Inputs[2].props.value, '7')

      // Return to Page 1 -> Drink #1 retains unsaved Name draft AND reflects updated clean Stock ('11')
      await act(async () => {
        findButtonByLabel(renderer.root, 'Previous').props.onClick()
        await flushPromises()
      })

      const restoredRow1Inputs = renderer.root
        .findAllByType(RowType)[0]
        .findAllByType('input')
      assert.equal(restoredRow1Inputs[0].props.value, 'Reserve Espresso Draft')
      assert.equal(restoredRow1Inputs[2].props.value, '11')
    } finally {
      renderer?.unmount()
    }
  })

  it('clamps Inventory page and hands off focus cleanly when deleting the sole product on the final page or paginating read-only catalog', async () => {
    let twentyOneProducts = makeCatalog(21)
    api.get = (async (
      _url: string,
      config?: { params?: { limit?: number; offset?: number; cursor?: string } }
    ) => {
      const limit = config?.params?.limit ?? 20
      const offset = config?.params?.cursor
        ? Number(config.params.cursor)
        : (config?.params?.offset ?? 0)
      const hasMore = offset + limit < twentyOneProducts.length
      return {
        data: twentyOneProducts.slice(offset, offset + limit),
        headers: {
          'x-has-more': String(hasMore),
          ...(hasMore ? { 'x-next-cursor': String(offset + limit) } : {}),
        },
      }
    }) as typeof api.get
    api.delete = (async (url: string) => {
      const id = Number(url.split('/').pop())
      twentyOneProducts = twentyOneProducts.filter((p) => p.id !== id)
      return {
        data: { detail: 'Product deleted' },
      }
    }) as typeof api.delete

    const view = render(<Inventory />)
    try {
      await act(async () => {
        await flushPromises()
      })

      assert.equal(view.container.querySelectorAll('fieldset').length, 20)
      const nextBtn = view.container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Next')!
      await act(async () => {
        fireClick(nextBtn)
        await flushPromises()
      })

      // Page 2 mounts only item #21, and Next became disabled so focus moved to Previous
      assert.equal(view.container.querySelectorAll('fieldset').length, 1)
      const prevBtn = view.container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Previous')!
      assert.equal(view.document.activeElement, prevBtn)

      // Delete sole product (#21) on Page 2 -> confirm modal -> clamps back to Page 1 (20 items) and moves focus without dropping to body
      const delete21 = view.container
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete Drink #21')!
      fireClick(delete21)
      const confirmDelete21 = view.container
        .querySelector('dialog')!
        .querySelectorAll('button')
        .find((b) => b.textContent === 'Delete Product')!
      await act(async () => {
        fireClick(confirmDelete21)
        await flushPromises()
      })
      await act(async () => {
        await flushPromises()
      })

      assert.equal(view.container.querySelectorAll('fieldset').length, 20)
      assert.notEqual(view.document.activeElement, view.document.body)
    } finally {
      view.unmount()
    }

    // Also verify read-only staff persona paginates 500 items to 20 ReadOnlyProductRow elements
    const staffStorage = createMemoryStorage()
    staffStorage.setItem(
      'token',
      createTestJwt({
        sub: 'barista@coffee.test',
        is_manager: false,
        user_id: 2,
      })
    )
    ;(globalThis as Record<string, unknown>).localStorage = staffStorage
    const fiveHundredProducts = makeCatalog(500)
    api.get = (async (
      _url: string,
      config?: { params?: { limit?: number; offset?: number; cursor?: string } }
    ) => {
      const limit = config?.params?.limit ?? 20
      const offset = config?.params?.cursor
        ? Number(config.params.cursor)
        : (config?.params?.offset ?? 0)
      const hasMore = offset + limit < fiveHundredProducts.length
      return {
        data: fiveHundredProducts.slice(offset, offset + limit),
        headers: {
          'x-has-more': String(hasMore),
          ...(hasMore ? { 'x-next-cursor': String(offset + limit) } : {}),
        },
      }
    }) as typeof api.get

    const ReadOnlyType =
      (ReadOnlyProductRow as unknown as { type?: React.ElementType }).type ??
      ReadOnlyProductRow

    let staffRenderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        staffRenderer = TestRenderer.create(<Inventory />)
        await flushPromises()
      })

      assert.equal(staffRenderer.root.findAllByType(ReadOnlyType).length, 20)
    } finally {
      staffRenderer?.unmount()
    }
  })

  it('windows 500 products in OrderCreator to <= 15 ProductPickerRow subtrees with full scroll height and allocates zero ProductPickerRow elements on status changes', async () => {
    const catalog = makeCatalog(500)
    api.get = (async (url: string) => {
      if (url === '/inventory' || url === '/inventory/')
        return { data: catalog }
      if (url === '/orders' || url === '/orders/') {
        return { data: [], headers: { 'x-has-more': 'false' } }
      }
      throw new Error(`Unexpected GET ${url}`)
    }) as typeof api.get

    const PickerRowType =
      (ProductPickerRow as unknown as { type?: React.ElementType }).type ??
      ProductPickerRow

    const originalCreateElement = React.createElement
    let pickerRowElementAllocations = 0

    const countIfPickerRow = (type: unknown) => {
      if (
        type === ProductPickerRow ||
        type === ProductOrderRow ||
        type === PickerRowType
      ) {
        pickerRowElementAllocations += 1
      }
    }

    onJsxElement = countIfPickerRow
    React.createElement = ((type: unknown, ...rest: unknown[]) => {
      countIfPickerRow(type)
      return (originalCreateElement as (...a: unknown[]) => unknown)(
        type,
        ...rest
      )
    }) as typeof React.createElement

    const originalArraySlice = Array.prototype.slice
    const originalArrayMap = Array.prototype.map
    let fullCatalogMapScans = 0
    Array.prototype.map = function <T, U>(
      this: T[],
      callbackfn: (value: T, index: number, array: T[]) => U,
      thisArg?: unknown
    ): U[] {
      if (
        this.length === 500 &&
        this[0] &&
        typeof this[0] === 'object' &&
        'stock' in (this[0] as Record<string, unknown>)
      ) {
        fullCatalogMapScans += 1
      }
      return originalArrayMap.call(this, callbackfn, thisArg) as U[]
    }

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Orders />)
        await flushPromises()
      })

      // Orders page has 2 <select> elements (Status Filter and Page Size; OrderCreator omits manual status dropdown)
      assert.equal(renderer.root.findAllByType('select').length, 2)

      // At scrollTop = 0, mounts <= 15 ProductPickerRow subtrees inside max-h-80
      const initialMountedRows = renderer.root.findAllByType(PickerRowType)
      assert.ok(
        initialMountedRows.length > 0 && initialMountedRows.length <= 15,
        `Expected 1..15 mounted ProductPickerRow subtrees, got ${initialMountedRows.length}`
      )
      assert.equal(initialMountedRows[0].props.product.id, 1)

      const scrollContainer = renderer.root.find(
        (n) =>
          n.type === 'div' &&
          typeof n.props.className === 'string' &&
          n.props.className.includes('max-h-80')
      )
      const spacerWrapper = scrollContainer.find(
        (n) =>
          n.type === 'div' &&
          typeof n.props.className === 'string' &&
          n.props.className.includes('flex-col') &&
          n.props.className.includes('gap-2')
      )
      // Total height invariant: startIndex * 70 + mountedRows * 70 - 8 + (500 - endIndex) * 70 === 34992
      const initialPadTop = parseInt(
        spacerWrapper.props.style?.paddingTop ?? '0',
        10
      )
      const initialPadBottom = parseInt(
        spacerWrapper.props.style?.paddingBottom ?? '0',
        10
      )
      assert.equal(initialPadTop, 0)
      assert.equal(
        initialPadTop + initialMountedRows.length * 70 - 8 + initialPadBottom,
        500 * 70 - 8
      )

      // OrderCreator omits manual status dropdown; changing Orders Status Filter allocates ZERO ProductPickerRow elements and scans ZERO catalog products
      pickerRowElementAllocations = 0
      fullCatalogMapScans = 0
      const creator = renderer.root.findByType(
        (OrderCreator as unknown as { type?: React.ElementType }).type ??
          OrderCreator
      )
      assert.equal(creator.findAllByType('select').length, 0)
      const statusFilterSelect = renderer.root.findByProps({
        id: 'orders-status-filter',
      })
      await act(async () => {
        statusFilterSelect.props.onChange({ target: { value: 'in_progress' } })
        await flushPromises()
      })
      assert.equal(pickerRowElementAllocations, 0)
      assert.equal(fullCatalogMapScans, 0)

      // Editing Drink #1 quantity updates cart summary, allocates only the mounted window (<= 15), and scans ZERO 500-item arrays
      pickerRowElementAllocations = 0
      fullCatalogMapScans = 0
      const firstQtyInput = initialMountedRows[0].findByType('input')
      await act(async () => {
        firstQtyInput.props.onChange({ target: { value: '3' } })
      })
      assert.ok(
        pickerRowElementAllocations > 0 && pickerRowElementAllocations <= 15,
        `Expected <= 15 element allocations on qty edit, got ${pickerRowElementAllocations}`
      )
      assert.equal(fullCatalogMapScans, 0)

      // Scroll to middle of 500-item menu (scrollTop = 14000 -> row 200)
      await act(async () => {
        scrollContainer.props.onScroll({
          currentTarget: { scrollTop: 14000, clientHeight: 320 },
        })
      })
      const midMountedRows = renderer.root.findAllByType(PickerRowType)
      assert.ok(
        midMountedRows.length <= 15,
        `Expected <= 15 mounted rows mid-scroll, got ${midMountedRows.length}`
      )
      assert.ok(
        midMountedRows.some((r) => r.props.product.id === 201),
        'Expected Drink #201 to be mounted at scrollTop = 14000'
      )
      const midPadTop = parseInt(
        spacerWrapper.props.style?.paddingTop ?? '0',
        10
      )
      const midPadBottom = parseInt(
        spacerWrapper.props.style?.paddingBottom ?? '0',
        10
      )
      assert.equal(
        midPadTop + midMountedRows.length * 70 - 8 + midPadBottom,
        500 * 70 - 8
      )

      // Add Drink #201 while scrolled mid-list; off-screen Drink #1 remains in cart summary
      const row201 = midMountedRows.find((r) => r.props.product.id === 201)!
      await act(async () => {
        row201.findByType('input').props.onChange({ target: { value: '2' } })
      })
      const cartItems = renderer.root
        .findByType('ul')
        .findAllByType('li')
        .map(getText)
      assert.deepEqual(cartItems, ['Drink #1 × 3$9.00', 'Drink #201 × 2$6.00'])

      // Scroll back to top -> Drink #1 input restores quantity 3 from cart state
      await act(async () => {
        scrollContainer.props.onScroll({
          currentTarget: { scrollTop: 0, clientHeight: 320 },
        })
      })
      const topRow1 = renderer.root
        .findAllByType(PickerRowType)
        .find((r) => r.props.product.id === 1)!
      assert.equal(topRow1.findByType('input').props.value, 3)
    } finally {
      onJsxElement = null
      React.createElement = originalCreateElement
      Array.prototype.slice = originalArraySlice
      Array.prototype.map = originalArrayMap
      renderer?.unmount()
    }
  })
})
