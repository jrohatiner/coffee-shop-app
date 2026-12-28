import React from 'react'
import TestRenderer, { act, ReactTestInstance } from 'react-test-renderer'
import { formatReportDate } from '../lib/dateFormat'
import type { InputProps } from '../components/ui/Input'
import type { ButtonProps } from '../components/ui/Button'
import type OrderDetailModalComponent from '../components/OrderDetailModal'
import type { Table as TableComponent } from '../components/ui/Table'

;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const mockApi = {
  get: jest.fn(),
  post: jest.fn(),
  put: jest.fn(),
  delete: jest.fn(),
}

jest.mock('../lib/api', () => ({
  __esModule: true,
  default: {
    get: (...args: unknown[]) => mockApi.get(...args),
    post: (...args: unknown[]) => mockApi.post(...args),
    put: (...args: unknown[]) => mockApi.put(...args),
    delete: (...args: unknown[]) => mockApi.delete(...args),
  },
}))

const mockToast = jest.fn()
jest.mock('../components/ui/use-toast', () => ({
  toast: (...args: unknown[]) => mockToast(...args),
}))

const mockRouterPush = jest.fn(() => Promise.resolve(true))
jest.mock('next/router', () => ({
  useRouter: () => ({
    pathname: '/inventory',
    query: {},
    push: mockRouterPush,
  }),
}))

const mockUser = {
  exp: 4102444800,
  sub: 'manager',
  user_id: 1,
  is_manager: true,
}
let currentAuthUser: {
  exp: number
  sub: string
  user_id?: number
  is_manager?: boolean
} | null = mockUser
jest.mock('../hooks/useAuth', () => ({
  useAuth: () => currentAuthUser,
  useAuthUser: () => currentAuthUser,
  clearAuthToken: jest.fn(),
}))

type Listener = (...args: unknown[]) => void
let socketListeners: Record<string, Listener[]> = {}
const mockSocket = {
  on: jest.fn((event: string, cb: Listener) => {
    socketListeners[event] = socketListeners[event] || []
    socketListeners[event].push(cb)
  }),
  disconnect: jest.fn(),
}
type MockSocket = typeof mockSocket
const mockUseSocket = jest.fn(
  (onReady?: (s: MockSocket) => void, enabled = true) => {
    React.useEffect(() => {
      if (enabled && onReady) onReady(mockSocket)
    }, [onReady, enabled])
    return { current: enabled ? mockSocket : null }
  }
)
jest.mock('../hooks/useSocket', () => {
  const actual = jest.requireActual('../hooks/useSocket')
  return {
    ...actual,
    useSocket: (onReady?: (s: MockSocket) => void, enabled?: boolean) =>
      mockUseSocket(onReady, enabled),
    useSocketStatus: () => ({
      status: 'connected',
      reconnectNow: jest.fn(),
    }),
  }
})

const inputRenderSpy = jest.fn()
jest.mock('../components/ui/Input', () => {
  const actual = jest.requireActual('../components/ui/Input')
  const WrappedInput = React.forwardRef(
    (props: InputProps, ref: React.ForwardedRef<HTMLInputElement>) => {
      inputRenderSpy(props)
      return React.createElement(actual.Input, { ...props, ref })
    }
  )
  WrappedInput.displayName = 'WrappedInput'
  return {
    __esModule: true,
    Input: WrappedInput,
    default: WrappedInput,
  }
})

const buttonRenderSpy = jest.fn()
jest.mock('../components/ui/Button', () => {
  const actual = jest.requireActual('../components/ui/Button')
  const WrappedButton = React.forwardRef(
    (props: ButtonProps, ref: React.ForwardedRef<HTMLButtonElement>) => {
      buttonRenderSpy(props)
      return React.createElement(actual.Button, { ...props, ref })
    }
  )
  WrappedButton.displayName = 'WrappedButton'
  return {
    __esModule: true,
    Button: WrappedButton,
    default: WrappedButton,
  }
})

const tableRenderSpy = jest.fn()
jest.mock('../components/ui/Table', () => {
  const actual = jest.requireActual('../components/ui/Table')
  const WrappedTable = (props: React.ComponentProps<typeof TableComponent>) => {
    tableRenderSpy(props)
    return React.createElement(actual.Table, props)
  }
  return {
    __esModule: true,
    ...actual,
    Table: WrappedTable,
    default: WrappedTable,
  }
})

const modalRenderSpy = jest.fn()
jest.mock('../components/OrderDetailModal', () => {
  const actual = jest.requireActual('../components/OrderDetailModal')
  const WrappedModal = (
    props: React.ComponentProps<typeof OrderDetailModalComponent>
  ) => {
    modalRenderSpy(props)
    return React.createElement(actual.default, props)
  }
  return {
    __esModule: true,
    default: WrappedModal,
  }
})

import Dashboard from '../pages/dashboard'
import Inventory, {
  CreateProductForm,
  ProductRow,
  ReadOnlyProductRow,
} from '../pages/inventory'
import Users, { CreateUserForm, UserRow } from '../pages/users'
import Orders, {
  OrderCreator,
  OrdersTable,
  ProductPickerRow,
} from '../pages/orders'
import Reports from '../pages/reports'

const flushPromises = () => new Promise((resolve) => setImmediate(resolve))

function resetAllSpies() {
  inputRenderSpy.mockClear()
  buttonRenderSpy.mockClear()
  tableRenderSpy.mockClear()
  modalRenderSpy.mockClear()
}

function getVisibleButtonText(b: ReactTestInstance): string {
  return b.children
    .filter((child): child is string => typeof child === 'string')
    .join('')
    .trim()
}

function findButtonByText(
  root: ReactTestInstance,
  label: string
): ReactTestInstance {
  const buttons = root.findAllByType('button')
  const match = buttons.find((b) => getVisibleButtonText(b) === label)
  if (!match) throw new Error(`Button "${label}" not found`)
  return match
}

function findAllMemo(
  root: ReactTestInstance,
  memoComp: React.ElementType | { type?: React.ElementType }
): ReactTestInstance[] {
  const target =
    typeof memoComp === 'object' &&
    memoComp !== null &&
    'type' in memoComp &&
    memoComp.type
      ? memoComp.type
      : (memoComp as React.ElementType)
  return root.findAllByType(target)
}

describe('Staff pages state isolation and row memoization', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    socketListeners = {}
    currentAuthUser = mockUser
  })

  describe('Inventory page', () => {
    const makeProducts = () => [
      { id: 1, name: 'Espresso', price: 3.0, stock: 10 },
      { id: 2, name: 'Latte', price: 4.5, stock: 20 },
      { id: 3, name: 'Cappuccino', price: 4.25, stock: 15 },
      { id: 4, name: 'Cold Brew', price: 5.0, stock: 8 },
    ]

    test('typing in CreateProductForm causes zero ProductRow renders and preserves input on failed POST', async () => {
      const initialProducts = makeProducts()
      mockApi.get.mockResolvedValue({ data: initialProducts })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Inventory />)
        await flushPromises()
      })

      expect(findAllMemo(renderer.root, ProductRow)).toHaveLength(4)
      resetAllSpies()

      const createForm = findAllMemo(renderer.root, CreateProductForm)[0]
      const [nameInput, priceInput, stockInput] =
        createForm.findAllByType('input')

      await act(async () => {
        nameInput.props.onChange({ target: { value: 'Flat White' } })
        priceInput.props.onChange({ target: { value: '4.75' } })
        stockInput.props.onChange({ target: { value: '30' } })
      })

      // Zero renders of ProductRow inputs (which have no placeholder) or Save/Delete buttons
      const rowInputRenders = inputRenderSpy.mock.calls.filter(
        ([props]) => !props.placeholder
      )
      const rowButtonRenders = buttonRenderSpy.mock.calls.filter(
        ([props]) => props.children === 'Save' || props.children === 'Delete'
      )
      expect(rowInputRenders).toHaveLength(0)
      expect(rowButtonRenders).toHaveLength(0)

      // Failed POST preserves form state
      mockApi.post.mockRejectedValueOnce({
        response: { data: { detail: 'Duplicate name' } },
      })
      const addButton = findButtonByText(renderer.root, 'Add Product')
      await act(async () => {
        await addButton.props.onClick()
      })

      const afterFailInputs = findAllMemo(
        renderer.root,
        CreateProductForm
      )[0].findAllByType('input')
      expect(afterFailInputs[0].props.value).toBe('Flat White')
      expect(afterFailInputs[1].props.value).toBe('4.75')
      expect(afterFailInputs[2].props.value).toBe('30')

      // Successful POST resets form state and reloads inventory
      mockApi.post.mockResolvedValueOnce({ data: { id: 5 } })
      await act(async () => {
        await addButton.props.onClick()
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenCalledWith('/inventory/', {
        params: { limit: 20 },
        signal: expect.any(AbortSignal),
      })
      expect(mockApi.post).toHaveBeenLastCalledWith('/inventory/', {
        name: 'Flat White',
        price: 4.75,
        stock: 30,
      })
      const afterSuccessInputs = findAllMemo(
        renderer.root,
        CreateProductForm
      )[0].findAllByType('input')
      expect(afterSuccessInputs[0].props.value).toBe('')
      expect(afterSuccessInputs[1].props.value).toBe('')
      expect(afterSuccessInputs[2].props.value).toBe('')

      renderer.unmount()
    })

    test('ProductRow edits draft immutably without re-rendering sibling rows, syncs on stock_update, and deletes', async () => {
      const initialProducts = makeProducts()
      const originalFirst = initialProducts[0]
      mockApi.get.mockResolvedValue({ data: initialProducts })
      mockApi.put.mockResolvedValue({ data: {} })
      mockApi.delete.mockResolvedValue({ data: {} })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Inventory />)
        await flushPromises()
      })

      const rows = findAllMemo(renderer.root, ProductRow)
      const firstRowInputs = rows[0].findAllByType('input')
      resetAllSpies()

      await act(async () => {
        firstRowInputs[0].props.onChange({
          target: { value: 'Double Espresso' },
        })
      })
      await act(async () => {
        firstRowInputs[1].props.onChange({ target: { value: '3.75' } })
      })
      await act(async () => {
        firstRowInputs[2].props.onChange({ target: { value: '14' } })
      })

      // Original product object was never mutated in place
      expect(originalFirst).toEqual({
        id: 1,
        name: 'Espresso',
        price: 3.0,
        stock: 10,
      })

      // Only row 0 re-rendered across the 3 field edits (3 Save button renders total, 0 for rows 1..3)
      const saveButtonRenders = buttonRenderSpy.mock.calls.filter(
        ([props]) => props.children === 'Save'
      )
      expect(saveButtonRenders).toHaveLength(3)

      // Saving sends a new object with updated draft values while keeping original unmutated
      mockApi.get.mockResolvedValueOnce({
        data: [
          { id: 1, name: 'Double Espresso', price: 3.75, stock: 14 },
          ...initialProducts.slice(1),
        ],
      })
      const firstRowSave = findButtonByText(rows[0], 'Save')
      await act(async () => {
        await firstRowSave.props.onClick()
        await flushPromises()
      })

      expect(mockApi.put).toHaveBeenCalledWith('/inventory/1', {
        id: 1,
        name: 'Double Espresso',
        price: 3.75,
        stock: 14,
      })
      expect(originalFirst).toEqual({
        id: 1,
        name: 'Espresso',
        price: 3.0,
        stock: 10,
      })

      // Server stock_update event refreshes draft values via useEffect
      mockApi.get.mockResolvedValueOnce({
        data: [
          { id: 1, name: 'Double Espresso', price: 3.75, stock: 6 },
          ...initialProducts.slice(1),
        ],
      })
      await act(async () => {
        socketListeners['stock_update']?.forEach((cb) => cb())
        await flushPromises()
      })

      const updatedFirstRowInputs = findAllMemo(
        renderer.root,
        ProductRow
      )[0].findAllByType('input')
      expect(updatedFirstRowInputs[2].props.value).toBe('6')

      // Deleting a row opens confirmation dialog and invokes DELETE /inventory/:id after confirm
      const secondRowDelete = findButtonByText(
        findAllMemo(renderer.root, ProductRow)[1],
        'Delete'
      )
      mockApi.get.mockResolvedValueOnce({
        data: initialProducts.filter((p) => p.id !== 2),
      })
      await act(async () => {
        secondRowDelete.props.onClick()
      })
      expect(mockApi.delete).not.toHaveBeenCalled()
      const confirmDeleteBtn = findButtonByText(renderer.root, 'Delete Product')
      await act(async () => {
        await confirmDeleteBtn.props.onClick()
        await flushPromises()
      })
      expect(mockApi.delete).toHaveBeenCalledWith('/inventory/2')

      renderer.unmount()
    })

    test('reconciles authoritative POST/PUT/DELETE responses and remote stock_update deltas with zero GET /inventory calls while preserving sibling drafts', async () => {
      const initialProducts = makeProducts()
      mockApi.get.mockResolvedValue({ data: initialProducts })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Inventory />)
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenCalledTimes(1)
      mockApi.get.mockClear()
      mockToast.mockClear()

      // Edit unsaved draft on sibling row #2 (Latte) so we can verify remote updates do not wipe it
      const initialRows = findAllMemo(renderer.root, ProductRow)
      await act(async () => {
        initialRows[1]
          .findAllByType('input')[0]
          .props.onChange({ target: { value: 'Iced Latte Draft' } })
      })

      // 1. Authoritative POST /inventory appends in place, triggers 0 GET /inventory calls, suppresses echo toast
      const createForm = findAllMemo(renderer.root, CreateProductForm)[0]
      const [nameInput, priceInput, stockInput] =
        createForm.findAllByType('input')
      await act(async () => {
        nameInput.props.onChange({ target: { value: 'Matcha Latte' } })
        priceInput.props.onChange({ target: { value: '5.50' } })
        stockInput.props.onChange({ target: { value: '25' } })
      })

      const createdProduct = {
        id: 5,
        name: 'Matcha Latte',
        price: 5.5,
        stock: 25,
      }
      resetAllSpies()
      mockApi.post.mockResolvedValueOnce({ data: createdProduct })
      const addButton = findButtonByText(renderer.root, 'Add Product')
      await act(async () => {
        await addButton.props.onClick()
        await flushPromises()
      })

      expect(findAllMemo(renderer.root, ProductRow)).toHaveLength(5)
      expect(mockApi.get).not.toHaveBeenCalled()
      // Zero sibling ProductRow re-renders: only the 1 newly appended row mounts
      const saveButtonRendersAfterCreate = buttonRenderSpy.mock.calls.filter(
        ([props]) => props.children === 'Save'
      )
      expect(saveButtonRendersAfterCreate).toHaveLength(1)
      const siblingRowInputRenders = inputRenderSpy.mock.calls.filter(
        ([props]) =>
          !props.placeholder &&
          props.value !== 'Matcha Latte' &&
          props.value !== '5.5' &&
          props.value !== '25'
      )
      expect(siblingRowInputRenders).toHaveLength(0)
      expect(mockToast).toHaveBeenCalledTimes(1)
      expect(mockToast).toHaveBeenCalledWith({
        title: 'Product created',
        description: 'Matcha Latte',
      })

      // Local socket echo for create is suppressed (no Inventory Changed toast, no GET /inventory)
      mockToast.mockClear()
      await act(async () => {
        socketListeners['stock_update']?.forEach((cb) =>
          cb({ updated: [createdProduct], deleted_ids: [] })
        )
        await flushPromises()
      })
      expect(mockToast).not.toHaveBeenCalled()
      expect(mockApi.get).not.toHaveBeenCalled()

      // 2. Authoritative PUT /inventory/1 updates row in place, skips sibling renders, suppresses echo toast
      const rowsAfterCreate = findAllMemo(renderer.root, ProductRow)
      await act(async () => {
        rowsAfterCreate[0]
          .findAllByType('input')[2]
          .props.onChange({ target: { value: '42' } })
      })
      resetAllSpies()
      mockToast.mockClear()

      const updatedEspresso = { id: 1, name: 'Espresso', price: 3.0, stock: 42 }
      mockApi.put.mockResolvedValueOnce({ data: updatedEspresso })
      const saveRow0 = findButtonByText(rowsAfterCreate[0], 'Save')
      await act(async () => {
        await saveRow0.props.onClick()
        await flushPromises()
      })

      expect(mockApi.get).not.toHaveBeenCalled()
      expect(mockToast).toHaveBeenCalledTimes(1)
      expect(mockToast).toHaveBeenCalledWith({
        title: 'Saved',
        description: 'Espresso',
      })

      mockToast.mockClear()
      await act(async () => {
        socketListeners['stock_update']?.forEach((cb) =>
          cb({ updated: [updatedEspresso], deleted_ids: [] })
        )
        await flushPromises()
      })
      expect(mockToast).not.toHaveBeenCalled()
      expect(mockApi.get).not.toHaveBeenCalled()

      // 3. Authoritative DELETE /inventory/4 removes row in place and suppresses echo toast
      mockToast.mockClear()
      mockApi.delete.mockResolvedValueOnce({
        data: { detail: 'Product deleted' },
      })
      const row4Delete = findButtonByText(
        findAllMemo(renderer.root, ProductRow)[3],
        'Delete'
      )
      await act(async () => {
        row4Delete.props.onClick()
      })
      const confirmRow4Delete = findButtonByText(
        renderer.root,
        'Delete Product'
      )
      await act(async () => {
        await confirmRow4Delete.props.onClick()
        await flushPromises()
      })

      expect(findAllMemo(renderer.root, ProductRow)).toHaveLength(4)
      expect(mockApi.get).not.toHaveBeenCalled()
      expect(mockToast).toHaveBeenCalledTimes(1)
      expect(mockToast).toHaveBeenCalledWith({ title: 'Product deleted' })

      mockToast.mockClear()
      await act(async () => {
        socketListeners['stock_update']?.forEach((cb) =>
          cb({ updated: [], deleted_ids: [4] })
        )
        await flushPromises()
      })
      expect(mockToast).not.toHaveBeenCalled()
      expect(mockApi.get).not.toHaveBeenCalled()

      // 4. Remote stock_update delta updates affected row only, skips sibling re-renders, preserves unsaved sibling draft
      resetAllSpies()
      mockToast.mockClear()
      await act(async () => {
        socketListeners['stock_update']?.forEach((cb) =>
          cb({
            updated: [{ id: 3, name: 'Cappuccino', price: 4.25, stock: 9 }],
            deleted_ids: [],
          })
        )
        await flushPromises()
      })

      expect(mockToast).toHaveBeenCalledWith({ title: 'Inventory Changed' })
      expect(mockApi.get).not.toHaveBeenCalled()

      // Only Cappuccino's ProductRow re-rendered (1 Save button render on ProductRow mount/update + Effect sync)
      const currentRows = findAllMemo(renderer.root, ProductRow)
      expect(currentRows[2].findAllByType('input')[2].props.value).toBe('9')
      // Sibling row #2 (Latte) kept its unsaved draft text intact!
      expect(currentRows[1].findAllByType('input')[0].props.value).toBe(
        'Iced Latte Draft'
      )
      const renderedLegends = currentRows.map((r) =>
        r.findByType('legend').children.join('')
      )
      expect(renderedLegends).toEqual([
        'Espresso',
        'Latte',
        'Cappuccino',
        'Matcha Latte',
      ])

      renderer.unmount()
    })

    test('standalone CreateProductForm fallback posts to canonical /inventory/', async () => {
      const onCreated = jest.fn()
      mockApi.post.mockResolvedValueOnce({
        data: { id: 9, name: 'Cortado', price: 4.25, stock: 12 },
      })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(
          <CreateProductForm onCreated={onCreated} />
        )
      })

      const [nameInput, priceInput, stockInput] =
        renderer.root.findAllByType('input')
      await act(async () => {
        nameInput.props.onChange({ target: { value: 'Cortado' } })
        priceInput.props.onChange({ target: { value: '4.25' } })
        stockInput.props.onChange({ target: { value: '12' } })
      })

      const addButton = findButtonByText(renderer.root, 'Add Product')
      await act(async () => {
        await addButton.props.onClick()
        await flushPromises()
      })

      expect(mockApi.post).toHaveBeenCalledWith('/inventory/', {
        name: 'Cortado',
        price: 4.25,
        stock: 12,
      })
      expect(onCreated).toHaveBeenCalledWith({
        id: 9,
        name: 'Cortado',
        price: 4.25,
        stock: 12,
      })

      renderer.unmount()
    })

    test('malformed POST /inventory/ response triggers exactly one GET /inventory/ fallback without aborting it', async () => {
      const initialProducts = makeProducts()
      mockApi.get.mockResolvedValueOnce({ data: initialProducts })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Inventory />)
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenCalledTimes(1)
      mockApi.get.mockClear()

      const createForm = findAllMemo(renderer.root, CreateProductForm)[0]
      const [nameInput, priceInput, stockInput] =
        createForm.findAllByType('input')
      await act(async () => {
        nameInput.props.onChange({ target: { value: 'Cortado' } })
        priceInput.props.onChange({ target: { value: '4.00' } })
        stockInput.props.onChange({ target: { value: '12' } })
      })

      const reloadedProducts = [
        ...initialProducts,
        { id: 5, name: 'Cortado', price: 4.0, stock: 12 },
      ]
      // Malformed response missing name/price/stock -> toProductItem returns null
      mockApi.post.mockResolvedValueOnce({ data: { id: 5 } })
      mockApi.get.mockResolvedValueOnce({ data: reloadedProducts })

      const addButton = findButtonByText(renderer.root, 'Add Product')
      await act(async () => {
        await addButton.props.onClick()
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenCalledTimes(1)
      expect(mockApi.get).toHaveBeenCalledWith(
        '/inventory/',
        expect.objectContaining({ params: { limit: 20 } })
      )
      const fallbackConfig = mockApi.get.mock.calls[0][1] as {
        signal?: AbortSignal
      }
      expect(fallbackConfig.signal?.aborted).toBe(false)
      expect(findAllMemo(renderer.root, ProductRow)).toHaveLength(5)

      renderer.unmount()
    })

    test('create with non-matching active searchQuery triggers zero GET /inventory/ calls and leaves list unchanged', async () => {
      const initialProducts = makeProducts()
      const filteredProducts = [initialProducts[1]] // Latte
      mockApi.get
        .mockResolvedValueOnce({ data: initialProducts })
        .mockResolvedValueOnce({ data: filteredProducts })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Inventory />)
        await flushPromises()
      })

      const searchInput = renderer.root.findByProps({ id: 'inventory-search' })
      await act(async () => {
        searchInput.props.onChange({ target: { value: 'latte' } })
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300))
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenLastCalledWith(
        '/inventory/',
        expect.objectContaining({ params: { limit: 20, q: 'latte' } })
      )
      expect(findAllMemo(renderer.root, ProductRow)).toHaveLength(1)

      mockApi.get.mockClear()
      resetAllSpies()

      // Non-matching product: zero fetches, list unchanged, zero row renders
      const createForm = findAllMemo(renderer.root, CreateProductForm)[0]
      const [nameInput, priceInput, stockInput] =
        createForm.findAllByType('input')
      await act(async () => {
        nameInput.props.onChange({ target: { value: 'Americano' } })
        priceInput.props.onChange({ target: { value: '3.25' } })
        stockInput.props.onChange({ target: { value: '18' } })
      })
      resetAllSpies()

      mockApi.post.mockResolvedValueOnce({
        data: { id: 6, name: 'Americano', price: 3.25, stock: 18 },
      })
      const addButton = findButtonByText(renderer.root, 'Add Product')
      await act(async () => {
        await addButton.props.onClick()
        await flushPromises()
      })

      expect(mockApi.get).not.toHaveBeenCalled()
      expect(findAllMemo(renderer.root, ProductRow)).toHaveLength(1)
      expect(
        buttonRenderSpy.mock.calls.filter(
          ([props]) => props.children === 'Save'
        )
      ).toHaveLength(0)

      // Matching product (case-insensitive): reconciles in place with zero GET calls and zero sibling renders
      await act(async () => {
        nameInput.props.onChange({ target: { value: 'Iced LATTE' } })
        priceInput.props.onChange({ target: { value: '5.25' } })
        stockInput.props.onChange({ target: { value: '14' } })
      })
      resetAllSpies()

      mockApi.post.mockResolvedValueOnce({
        data: { id: 7, name: 'Iced LATTE', price: 5.25, stock: 14 },
      })
      await act(async () => {
        await addButton.props.onClick()
        await flushPromises()
      })

      expect(mockApi.get).not.toHaveBeenCalled()
      expect(findAllMemo(renderer.root, ProductRow)).toHaveLength(2)
      expect(
        buttonRenderSpy.mock.calls.filter(
          ([props]) => props.children === 'Save'
        )
      ).toHaveLength(1)

      renderer.unmount()
    })

    test('full-page, hasMore, and page > 1 states fall back to one GET /inventory/ call on create', async () => {
      // 1. Full page (products.length === 20, hasMore === false)
      const fullPageProducts = Array.from({ length: 20 }, (_, i) => ({
        id: i + 1,
        name: `Coffee ${String(i + 1).padStart(2, '0')}`,
        price: 4.0,
        stock: 10,
      }))
      mockApi.get.mockResolvedValueOnce({
        data: fullPageProducts,
        headers: { 'x-has-more': 'false' },
      })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Inventory />)
        await flushPromises()
      })
      mockApi.get.mockClear()

      let createForm = findAllMemo(renderer.root, CreateProductForm)[0]
      let [nameInput, priceInput, stockInput] =
        createForm.findAllByType('input')
      await act(async () => {
        nameInput.props.onChange({ target: { value: 'Aardvark Roast' } })
        priceInput.props.onChange({ target: { value: '4.50' } })
        stockInput.props.onChange({ target: { value: '5' } })
      })
      mockApi.post.mockResolvedValueOnce({
        data: { id: 21, name: 'Aardvark Roast', price: 4.5, stock: 5 },
      })
      mockApi.get.mockResolvedValueOnce({
        data: fullPageProducts,
        headers: { 'x-has-more': 'true', 'x-next-cursor': 'cursor-page-2' },
      })

      let addButton = findButtonByText(renderer.root, 'Add Product')
      await act(async () => {
        await addButton.props.onClick()
        await flushPromises()
      })
      expect(mockApi.get).toHaveBeenCalledTimes(1)
      renderer.unmount()

      // 2. hasMore === true even with products.length < 20
      const partialWithMore = makeProducts()
      mockApi.get.mockResolvedValueOnce({
        data: partialWithMore,
        headers: { 'x-has-more': 'true', 'x-next-cursor': 'cursor-page-2' },
      })

      await act(async () => {
        renderer = TestRenderer.create(<Inventory />)
        await flushPromises()
      })
      mockApi.get.mockClear()

      createForm = findAllMemo(renderer.root, CreateProductForm)[0]
      ;[nameInput, priceInput, stockInput] = createForm.findAllByType('input')
      await act(async () => {
        nameInput.props.onChange({ target: { value: 'Breve' } })
        priceInput.props.onChange({ target: { value: '4.75' } })
        stockInput.props.onChange({ target: { value: '8' } })
      })
      mockApi.post.mockResolvedValueOnce({
        data: { id: 22, name: 'Breve', price: 4.75, stock: 8 },
      })
      mockApi.get.mockResolvedValueOnce({
        data: partialWithMore,
        headers: { 'x-has-more': 'true', 'x-next-cursor': 'cursor-page-2' },
      })

      addButton = findButtonByText(renderer.root, 'Add Product')
      await act(async () => {
        await addButton.props.onClick()
        await flushPromises()
      })
      expect(mockApi.get).toHaveBeenCalledTimes(1)

      // 3. page > 1 with hasMore === false and products.length < 20
      mockApi.get.mockClear()
      mockApi.get.mockResolvedValueOnce({
        data: [{ id: 30, name: 'Mocha', price: 4.75, stock: 6 }],
        headers: { 'x-has-more': 'false' },
      })
      const nextButton = findButtonByText(renderer.root, 'Next')
      await act(async () => {
        nextButton.props.onClick()
        await flushPromises()
      })
      expect(mockApi.get).toHaveBeenCalledTimes(1)
      mockApi.get.mockClear()

      createForm = findAllMemo(renderer.root, CreateProductForm)[0]
      ;[nameInput, priceInput, stockInput] = createForm.findAllByType('input')
      await act(async () => {
        nameInput.props.onChange({ target: { value: 'Macchiato' } })
        priceInput.props.onChange({ target: { value: '3.75' } })
        stockInput.props.onChange({ target: { value: '9' } })
      })
      mockApi.post.mockResolvedValueOnce({
        data: { id: 31, name: 'Macchiato', price: 3.75, stock: 9 },
      })
      mockApi.get.mockResolvedValueOnce({
        data: [
          { id: 31, name: 'Macchiato', price: 3.75, stock: 9 },
          { id: 30, name: 'Mocha', price: 4.75, stock: 6 },
        ],
        headers: { 'x-has-more': 'false' },
      })

      addButton = findButtonByText(renderer.root, 'Add Product')
      await act(async () => {
        await addButton.props.onClick()
        await flushPromises()
      })
      expect(mockApi.get).toHaveBeenCalledTimes(1)
      expect(mockApi.get).toHaveBeenCalledWith(
        '/inventory/',
        expect.objectContaining({
          params: { limit: 20, cursor: 'cursor-page-2' },
        })
      )

      renderer.unmount()
    })

    test('save surfaces API error detail, falls back to "Failed to save", and keeps unsaved row draft on failure', async () => {
      const initialProducts = makeProducts()
      mockApi.get.mockResolvedValue({ data: initialProducts })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Inventory />)
        await flushPromises()
      })

      const firstRow = findAllMemo(renderer.root, ProductRow)[0]
      const [nameInput, priceInput] = firstRow.findAllByType('input')
      await act(async () => {
        nameInput.props.onChange({ target: { value: 'Latte' } })
        priceInput.props.onChange({ target: { value: '3.75' } })
      })

      mockToast.mockClear()
      mockApi.put.mockRejectedValueOnce({
        isAxiosError: true,
        response: {
          status: 400,
          data: { detail: 'Product name already exists' },
        },
      })

      const saveBtn = findButtonByText(firstRow, 'Save')
      await act(async () => {
        await saveBtn.props.onClick()
        await flushPromises()
      })

      expect(mockToast).toHaveBeenCalledWith({
        title: 'Error',
        description: 'Product name already exists',
        variant: 'destructive',
      })

      // Unsaved row draft is preserved after failed save
      const afterApiErrorInputs = findAllMemo(
        renderer.root,
        ProductRow
      )[0].findAllByType('input')
      expect(afterApiErrorInputs[0].props.value).toBe('Latte')
      expect(afterApiErrorInputs[1].props.value).toBe('3.75')

      // Missing detail falls back to "Failed to save" and still preserves draft
      mockToast.mockClear()
      mockApi.put.mockRejectedValueOnce(new Error('Network down'))
      await act(async () => {
        await findButtonByText(
          findAllMemo(renderer.root, ProductRow)[0],
          'Save'
        ).props.onClick()
        await flushPromises()
      })

      expect(mockToast).toHaveBeenCalledWith({
        title: 'Error',
        description: 'Failed to save',
        variant: 'destructive',
      })
      const afterFallbackInputs = findAllMemo(
        renderer.root,
        ProductRow
      )[0].findAllByType('input')
      expect(afterFallbackInputs[0].props.value).toBe('Latte')
      expect(afterFallbackInputs[1].props.value).toBe('3.75')

      renderer.unmount()
    })
  })

  describe('Users page', () => {
    const initialUsers = [
      { id: 1, username: 'alice', is_manager: true },
      { id: 2, username: 'bob', is_manager: false },
      { id: 3, username: 'carol', is_manager: false },
    ]

    test('typing in CreateUserForm causes zero UserRow renders, preserves state on failed POST, and supports delete', async () => {
      mockApi.get.mockResolvedValue({ data: initialUsers })
      mockApi.delete.mockResolvedValue({ data: {} })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Users />)
        await flushPromises()
      })

      expect(findAllMemo(renderer.root, UserRow)).toHaveLength(3)
      resetAllSpies()

      const createUserForm = findAllMemo(renderer.root, CreateUserForm)[0]
      const [usernameInput, passwordInput, managerCheckbox] =
        createUserForm.findAllByType('input')

      await act(async () => {
        usernameInput.props.onChange({ target: { value: 'dave' } })
        passwordInput.props.onChange({ target: { value: 'secret123' } })
        managerCheckbox.props.onChange({ target: { checked: true } })
      })

      const deleteButtonRenders = buttonRenderSpy.mock.calls.filter(
        ([props]) => props.children === 'Delete'
      )
      expect(deleteButtonRenders).toHaveLength(0)

      // Failed POST preserves form input
      mockApi.post.mockRejectedValueOnce(new Error('Network error'))
      const createBtn = findButtonByText(renderer.root, 'Create User')
      await act(async () => {
        await createBtn.props.onClick()
      })

      const afterFailUserInputs = findAllMemo(
        renderer.root,
        CreateUserForm
      )[0].findAllByType('input')
      expect(afterFailUserInputs[0].props.value).toBe('dave')
      expect(afterFailUserInputs[1].props.value).toBe('secret123')
      expect(afterFailUserInputs[2].props.checked).toBe(true)

      // Successful POST resets form and reloads users
      mockApi.post.mockResolvedValueOnce({ data: { id: 4 } })
      await act(async () => {
        await createBtn.props.onClick()
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenCalledWith('/users/', {
        params: { limit: 20 },
        signal: expect.any(AbortSignal),
      })
      expect(mockApi.post).toHaveBeenLastCalledWith('/users/', {
        username: 'dave',
        password: 'secret123',
        is_manager: true,
      })
      const afterSuccessUserInputs = findAllMemo(
        renderer.root,
        CreateUserForm
      )[0].findAllByType('input')
      expect(afterSuccessUserInputs[0].props.value).toBe('')
      expect(afterSuccessUserInputs[1].props.value).toBe('')
      expect(afterSuccessUserInputs[2].props.checked).toBe(false)

      // Delete user via memoized UserRow callback after confirming modal
      const userRows = findAllMemo(renderer.root, UserRow)
      const secondDeleteBtn = findButtonByText(userRows[1], 'Delete')
      await act(async () => {
        secondDeleteBtn.props.onClick()
      })
      expect(mockApi.delete).not.toHaveBeenCalled()
      const confirmUserDeleteBtn = findButtonByText(
        renderer.root,
        'Delete User'
      )
      await act(async () => {
        await confirmUserDeleteBtn.props.onClick()
        await flushPromises()
      })
      expect(mockApi.delete).toHaveBeenCalledWith('/users/2')

      renderer.unmount()
    })

    test('reconciles POST and DELETE mutations locally with zero GET /users refetches and zero unchanged UserRow renders', async () => {
      const seedRows = [
        { id: 1, username: 'alice', is_manager: true },
        { id: 2, username: 'bob', is_manager: false },
        { id: 3, username: 'carol', is_manager: false },
      ]
      mockApi.get.mockResolvedValueOnce({
        data: seedRows,
        headers: { 'x-has-more': 'false' },
      })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Users />)
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenCalledTimes(1)
      expect(mockApi.get).toHaveBeenCalledWith('/users/', {
        params: { limit: 20 },
        signal: expect.any(AbortSignal),
      })
      expect(findAllMemo(renderer.root, UserRow)).toHaveLength(3)

      // 1. Authoritative POST /users appends UserOut in place with zero GET /users refetches and zero sibling UserRow renders
      const createUserForm = findAllMemo(renderer.root, CreateUserForm)[0]
      const [usernameInput, passwordInput, managerCheckbox] =
        createUserForm.findAllByType('input')
      await act(async () => {
        usernameInput.props.onChange({ target: { value: 'dave' } })
        passwordInput.props.onChange({ target: { value: 'secret123' } })
        managerCheckbox.props.onChange({ target: { checked: true } })
      })

      mockApi.get.mockClear()
      resetAllSpies()

      const createdUser = { id: 4, username: 'dave', is_manager: true }
      mockApi.post.mockResolvedValueOnce({ data: createdUser })
      const createBtn = findButtonByText(renderer.root, 'Create User')
      await act(async () => {
        await createBtn.props.onClick()
        await flushPromises()
      })

      expect(mockApi.get).not.toHaveBeenCalled()
      const rowsAfterCreate = findAllMemo(renderer.root, UserRow)
      expect(rowsAfterCreate).toHaveLength(4)
      expect(rowsAfterCreate[0].props.user).toBe(seedRows[0])
      expect(rowsAfterCreate[1].props.user).toBe(seedRows[1])
      expect(rowsAfterCreate[2].props.user).toBe(seedRows[2])
      expect(rowsAfterCreate[3].props.user).toEqual(createdUser)

      // Only the newly appended UserRow ('user dave') rendered its Delete button; unchanged rows rendered 0 times
      const createDeleteButtonRenders = buttonRenderSpy.mock.calls.filter(
        ([props]) => props.children === 'Delete'
      )
      expect(createDeleteButtonRenders).toHaveLength(1)
      expect(createDeleteButtonRenders[0][0].contextLabel).toBe('user dave')

      // 2. DELETE /users/2 filters deleted ID locally with zero GET /users refetches and zero remaining UserRow renders
      mockApi.get.mockClear()
      resetAllSpies()
      mockApi.delete.mockResolvedValueOnce({
        data: { detail: 'User deleted' },
      })

      const bobDeleteBtn = findButtonByText(rowsAfterCreate[1], 'Delete')
      await act(async () => {
        bobDeleteBtn.props.onClick()
        await flushPromises()
      })
      expect(mockApi.delete).not.toHaveBeenCalled()
      const confirmBobDeleteBtn = findButtonByText(renderer.root, 'Delete User')
      await act(async () => {
        await confirmBobDeleteBtn.props.onClick()
        await flushPromises()
      })

      expect(mockApi.delete).toHaveBeenCalledWith('/users/2')
      expect(mockApi.get).not.toHaveBeenCalled()

      const rowsAfterDelete = findAllMemo(renderer.root, UserRow)
      expect(rowsAfterDelete.map((r) => r.props.user.id)).toEqual([1, 3, 4])
      expect(rowsAfterDelete[0].props.user).toBe(seedRows[0])
      expect(rowsAfterDelete[1].props.user).toBe(seedRows[2])

      const deleteButtonRendersAfterDelete = buttonRenderSpy.mock.calls.filter(
        ([props]) => props.children === 'Delete'
      )
      expect(deleteButtonRendersAfterDelete).toHaveLength(0)

      renderer.unmount()
    })

    test('paginates with Previous/Next and x-has-more, sets hasMore when creating on a full page, and decrements page on deleting last row of later page', async () => {
      const page1Users = Array.from({ length: 20 }, (_, idx) => ({
        id: idx + 1,
        username: `user_${idx + 1}`,
        is_manager: idx === 0,
      }))
      const user21 = { id: 21, username: 'user_21', is_manager: false }
      let serverHasMoreOnPage1 = false
      let page2Users = [user21]

      mockApi.get.mockImplementation(
        (
          url: string,
          cfg?: { params?: { limit?: number; cursor?: string } }
        ) => {
          if (url === '/users/') {
            if (cfg?.params?.cursor === 'cursor-p2') {
              return Promise.resolve({
                data: page2Users,
                headers: { 'x-has-more': 'false' },
              })
            }
            return Promise.resolve({
              data: page1Users,
              headers: {
                'x-has-more': String(serverHasMoreOnPage1),
                ...(serverHasMoreOnPage1
                  ? { 'x-next-cursor': 'cursor-p2' }
                  : {}),
              },
            })
          }
          return Promise.resolve({ data: [] })
        }
      )

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Users />)
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenCalledWith('/users/', {
        params: { limit: 20 },
        signal: expect.any(AbortSignal),
      })
      expect(findButtonByText(renderer.root, 'Previous').props.disabled).toBe(
        true
      )
      expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(true)

      // Creating user_21 when page 1 is already full (20 rows) keeps page 1 rows intact, skips refetch, and flips hasMore to true
      const createUserForm = findAllMemo(renderer.root, CreateUserForm)[0]
      const [usernameInput, passwordInput] =
        createUserForm.findAllByType('input')
      await act(async () => {
        usernameInput.props.onChange({ target: { value: 'user_21' } })
        passwordInput.props.onChange({ target: { value: 'pass123' } })
      })

      mockApi.get.mockClear()
      resetAllSpies()
      serverHasMoreOnPage1 = true
      mockApi.post.mockResolvedValueOnce({ data: user21 })

      await act(async () => {
        await findButtonByText(renderer.root, 'Create User').props.onClick()
        await flushPromises()
      })

      expect(mockApi.get).not.toHaveBeenCalled()
      expect(findAllMemo(renderer.root, UserRow)).toHaveLength(20)
      expect(
        buttonRenderSpy.mock.calls.filter(
          ([props]) => props.children === 'Delete'
        )
      ).toHaveLength(0)
      expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(false)

      // Navigate Next -> refreshes cursor on full last page, then loads page 2 with cursor-p2
      await act(async () => {
        await findButtonByText(renderer.root, 'Next').props.onClick()
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenLastCalledWith('/users/', {
        params: { limit: 20, cursor: 'cursor-p2' },
        signal: expect.any(AbortSignal),
      })
      expect(findAllMemo(renderer.root, UserRow)).toHaveLength(1)
      expect(findAllMemo(renderer.root, UserRow)[0].props.user.id).toBe(21)
      expect(findButtonByText(renderer.root, 'Previous').props.disabled).toBe(
        false
      )
      expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(true)

      // Navigate Previous -> loads page 1 (no cursor), then Next back to page 2
      await act(async () => {
        findButtonByText(renderer.root, 'Previous').props.onClick()
        await flushPromises()
      })
      expect(mockApi.get).toHaveBeenLastCalledWith('/users/', {
        params: { limit: 20 },
        signal: expect.any(AbortSignal),
      })
      expect(findAllMemo(renderer.root, UserRow)).toHaveLength(20)

      await act(async () => {
        await findButtonByText(renderer.root, 'Next').props.onClick()
        await flushPromises()
      })
      expect(mockApi.get).toHaveBeenLastCalledWith('/users/', {
        params: { limit: 20, cursor: 'cursor-p2' },
        signal: expect.any(AbortSignal),
      })
      expect(findAllMemo(renderer.root, UserRow)).toHaveLength(1)

      // Deleting the final row on page 2 decrements page to 1, slices cursorStack, and loads page 1
      mockApi.get.mockClear()
      page2Users = []
      serverHasMoreOnPage1 = false
      mockApi.delete.mockResolvedValueOnce({
        data: { detail: 'User deleted' },
      })

      const lastPageDeleteBtn = findButtonByText(
        findAllMemo(renderer.root, UserRow)[0],
        'Delete'
      )
      await act(async () => {
        lastPageDeleteBtn.props.onClick()
        await flushPromises()
      })
      expect(mockApi.delete).not.toHaveBeenCalled()
      const confirmLastPageDeleteBtn = findButtonByText(
        renderer.root,
        'Delete User'
      )
      await act(async () => {
        await confirmLastPageDeleteBtn.props.onClick()
        await flushPromises()
      })

      expect(mockApi.delete).toHaveBeenCalledWith('/users/21')
      expect(mockApi.get).toHaveBeenCalledTimes(1)
      expect(mockApi.get).toHaveBeenCalledWith('/users/', {
        params: { limit: 20 },
        signal: expect.any(AbortSignal),
      })
      expect(findAllMemo(renderer.root, UserRow)).toHaveLength(20)
      expect(findButtonByText(renderer.root, 'Previous').props.disabled).toBe(
        true
      )
      expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(true)

      renderer.unmount()
    })

    test('renders shared PaginationControls with responsive reflow classes and polite status region', async () => {
      mockApi.get.mockImplementation((url: string) => {
        if (url === '/users/') {
          return Promise.resolve({
            data: [
              { id: 1, username: 'alice', is_manager: true },
              { id: 2, username: 'bob', is_manager: false },
            ],
            headers: { 'x-has-more': 'false' },
          })
        }
        return Promise.resolve({ data: [] })
      })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Users />)
        await flushPromises()
      })

      const statusEl = renderer.root.find(
        (node) =>
          node.type === 'div' &&
          node.props.role === 'status' &&
          node.props['aria-live'] === 'polite' &&
          typeof node.props.className === 'string' &&
          node.props.className.includes('min-w-0') &&
          node.props.className.includes('break-words')
      )
      expect(statusEl.children.join('')).toBe('Page 1 · Showing 2 users')

      const paginationContainer = statusEl.parent
      expect(paginationContainer).toBeTruthy()
      expect(paginationContainer?.props.className).toContain('flex-wrap')
      expect(paginationContainer?.props.className).toContain('gap-2')

      renderer.unmount()
    })
  })

  describe('Orders page', () => {
    const sampleProducts = [
      { id: 1, name: 'Espresso', price: 3.0, stock: 10 },
      { id: 2, name: 'Latte', price: 4.5, stock: 20 },
      { id: 3, name: 'Mocha', price: 5.0, stock: 12 },
    ]
    const sampleOrders = [
      {
        id: 101,
        status: 'pending',
        created_at: '2026-01-10T10:00:00Z',
        items: [{ id: 1, quantity: 2, product: { name: 'Espresso' } }],
      },
      {
        id: 102,
        status: 'completed',
        created_at: '2026-01-10T11:00:00Z',
        items: [{ id: 2, quantity: 1, product: { name: 'Latte' } }],
      },
      {
        id: 103,
        status: 'in_progress',
        created_at: '2026-01-10T12:00:00Z',
        items: [{ id: 3, quantity: 1, product: { name: 'Mocha' } }],
      },
    ]

    function setupOrdersApi() {
      mockApi.get.mockImplementation((url: string) => {
        if (url === '/orders/') return Promise.resolve({ data: sampleOrders })
        if (url.startsWith('/orders/')) {
          const id = Number(url.split('/').pop())
          return Promise.resolve({
            data: sampleOrders.find((o) => o.id === id) ?? sampleOrders[0],
          })
        }
        if (url === '/inventory/')
          return Promise.resolve({ data: sampleProducts })
        return Promise.resolve({ data: [] })
      })
    }

    test('cart edits and status changes isolate OrderCreator from OrdersTable and memoize sibling picker rows', async () => {
      setupOrdersApi()

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Orders />)
        await flushPromises()
      })

      expect(findAllMemo(renderer.root, ProductPickerRow)).toHaveLength(3)
      expect(findAllMemo(renderer.root, OrdersTable)).toHaveLength(1)
      resetAllSpies()

      const pickerRows = findAllMemo(renderer.root, ProductPickerRow)
      const firstQtyInput = pickerRows[0].findByType('input')
      const creatorInstance = findAllMemo(renderer.root, OrderCreator)[0]
      expect(creatorInstance.findAllByType('select')).toHaveLength(0)

      await act(async () => {
        firstQtyInput.props.onChange({ target: { value: '2' } })
      })
      await act(async () => {
        firstQtyInput.props.onChange({ target: { value: '4' } })
      })

      // OrdersTable and its View/Start/Complete/Cancel buttons rendered 0 times during cart edits
      expect(tableRenderSpy).toHaveBeenCalledTimes(0)
      const orderActionRenders = buttonRenderSpy.mock.calls.filter(
        ([props]) =>
          props.children === 'View' ||
          props.children === 'Start' ||
          props.children === 'Complete' ||
          props.children === 'Cancel'
      )
      expect(orderActionRenders).toHaveLength(0)

      // Only Product #1's picker Input re-rendered on the 2 quantity updates; Products #2 & #3 rendered 0 times
      const pickerNumberInputRenders = inputRenderSpy.mock.calls.filter(
        ([props]) => props.type === 'number'
      )
      expect(pickerNumberInputRenders).toHaveLength(2)

      // Failed order POST keeps cart intact; successful POST submits pending and resets cart
      mockApi.post.mockRejectedValueOnce({
        response: { data: { detail: 'Out of stock' } },
      })
      const createOrderBtn = findButtonByText(renderer.root, 'Create Order')
      await act(async () => {
        await createOrderBtn.props.onClick()
      })

      expect(
        findAllMemo(renderer.root, ProductPickerRow)[0].findByType('input')
          .props.value
      ).toBe(4)

      mockApi.post.mockResolvedValueOnce({ data: { id: 104 } })
      await act(async () => {
        await createOrderBtn.props.onClick()
        await flushPromises()
      })

      expect(mockApi.post).toHaveBeenLastCalledWith('/orders/', {
        status: 'pending',
        items: [{ product_id: 1, quantity: 4 }],
      })
      expect(
        findAllMemo(renderer.root, ProductPickerRow)[0].findByType('input')
          .props.value
      ).toBe(0)

      renderer.unmount()
    })

    test('toggling OrderDetailModal open and closed skips OrdersTable and OrderCreator renders', async () => {
      setupOrdersApi()
      mockApi.post.mockResolvedValue({ data: {} })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Orders />)
        await flushPromises()
      })

      resetAllSpies()

      // Open modal for Order #101
      const viewButtons = renderer.root
        .findAllByType('button')
        .filter((b) => getVisibleButtonText(b) === 'View')
      await act(async () => {
        viewButtons[0].props.onClick()
        await flushPromises()
      })

      expect(modalRenderSpy).toHaveBeenCalled()
      expect(modalRenderSpy.mock.calls[0][0].order.id).toBe(101)
      expect(tableRenderSpy).toHaveBeenCalledTimes(0)
      expect(inputRenderSpy).toHaveBeenCalledTimes(0)
      expect(
        buttonRenderSpy.mock.calls.filter(
          ([props]) =>
            props.type !== 'button' &&
            (props.children === 'View' ||
              props.children === 'Start' ||
              props.children === 'Complete' ||
              props.children === 'Cancel' ||
              props.children === 'Create Order')
        )
      ).toHaveLength(0)

      resetAllSpies()

      // Close modal
      const closeBtn = findButtonByText(renderer.root, 'Close')
      await act(async () => {
        closeBtn.props.onClick()
      })

      expect(modalRenderSpy).toHaveBeenCalledTimes(0)
      expect(tableRenderSpy).toHaveBeenCalledTimes(0)
      expect(inputRenderSpy).toHaveBeenCalledTimes(0)
      expect(buttonRenderSpy).toHaveBeenCalledTimes(0)
      expect(findAllMemo(renderer.root, OrderCreator)).toHaveLength(1)

      // Cancel action on active order opens confirmation modal and executes after confirm
      const cancelButtons = renderer.root
        .findAllByType('button')
        .filter((b) => getVisibleButtonText(b) === 'Cancel')
      expect(cancelButtons).toHaveLength(2) // pending + in_progress (completed has no Cancel button)
      await act(async () => {
        cancelButtons[0].props.onClick()
      })
      expect(mockApi.post).not.toHaveBeenCalledWith('/orders/101/cancel')
      const confirmCancelBtn = findButtonByText(renderer.root, 'Cancel Order')
      await act(async () => {
        await confirmCancelBtn.props.onClick()
        await flushPromises()
      })
      expect(mockApi.post).toHaveBeenCalledWith('/orders/101/cancel')

      renderer.unmount()
    })

    test('preserves pagination/filtering params and local socket echo deduplication without re-rendering OrderCreator', async () => {
      mockApi.get.mockImplementation((url: string) => {
        if (url === '/orders/') {
          return Promise.resolve({
            data: sampleOrders,
            headers: {
              'x-has-more': 'true',
              'x-next-cursor': 'orders-cursor-page-2',
            },
          })
        }
        if (url === '/inventory/')
          return Promise.resolve({ data: sampleProducts })
        return Promise.resolve({ data: [] })
      })
      mockApi.post.mockResolvedValue({
        data: {
          id: 105,
          status: 'pending',
          created_at: '2026-01-10T13:00:00Z',
        },
      })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Orders />)
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenCalledWith('/orders/', {
        params: { limit: 20 },
        signal: expect.any(AbortSignal),
      })

      resetAllSpies()

      const statusFilterSelect = renderer.root.findByProps({
        id: 'orders-status-filter',
      })
      const nextBtn = findButtonByText(renderer.root, 'Next')

      await act(async () => {
        nextBtn.props.onClick()
        await flushPromises()
      })
      expect(mockApi.get).toHaveBeenLastCalledWith('/orders/', {
        params: { limit: 20, cursor: 'orders-cursor-page-2' },
        signal: expect.any(AbortSignal),
      })

      await act(async () => {
        statusFilterSelect.props.onChange({ target: { value: 'pending' } })
        await flushPromises()
      })
      expect(mockApi.get).toHaveBeenLastCalledWith('/orders/', {
        params: { limit: 20, status: 'pending' },
        signal: expect.any(AbortSignal),
      })

      // Changing pagination and filters did not re-render OrderCreator's picker inputs
      const pickerInputRenders = inputRenderSpy.mock.calls.filter(
        ([props]) => props.type === 'number'
      )
      expect(pickerInputRenders).toHaveLength(0)

      // Local order creation suppresses immediate socket new_order & stock_update echoes
      const pickerRows = findAllMemo(renderer.root, ProductPickerRow)
      await act(async () => {
        pickerRows[0]
          .findByType('input')
          .props.onChange({ target: { value: '1' } })
      })

      mockToast.mockClear()
      const createOrderBtn = findButtonByText(renderer.root, 'Create Order')
      await act(async () => {
        await createOrderBtn.props.onClick()
        await flushPromises()
      })
      expect(mockToast).toHaveBeenCalledWith({ title: 'Order created' })

      mockToast.mockClear()
      mockApi.get.mockClear()
      await act(async () => {
        socketListeners['new_order']?.forEach((cb) =>
          cb({ id: 105, status: 'pending', created_at: '2026-01-10T13:00:00Z' })
        )
        socketListeners['stock_update']?.forEach((cb) => cb())
        await flushPromises()
      })
      // Echoes from our own local create were suppressed; subsequent remote event goes through
      expect(mockToast).not.toHaveBeenCalledWith({ title: 'New Order' })
      expect(mockApi.get).not.toHaveBeenCalled()

      await act(async () => {
        socketListeners['new_order']?.forEach((cb) =>
          cb({ id: 106, status: 'pending', created_at: '2026-01-10T14:00:00Z' })
        )
        await flushPromises()
      })
      expect(mockToast).toHaveBeenCalledWith({ title: 'New Order' })
      expect(mockApi.get).not.toHaveBeenCalled()

      renderer.unmount()
    })

    test('reconciles OrderOut.items[].product on create/cancel and remote stock_update deltas in place with zero GET /inventory calls', async () => {
      setupOrdersApi()

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Orders />)
        await flushPromises()
      })

      mockApi.get.mockClear()
      resetAllSpies()

      // 1. Create order returning authoritative OrderOut with items[].product -> 0 GET /inventory calls
      const pickerRows = findAllMemo(renderer.root, ProductPickerRow)
      const firstInputId = pickerRows[0].findByType('input').props.id
      await act(async () => {
        pickerRows[0]
          .findByType('input')
          .props.onChange({ target: { value: '2' } })
      })
      resetAllSpies()

      mockApi.post.mockResolvedValueOnce({
        data: {
          id: 110,
          status: 'pending',
          created_at: '2026-01-10T15:00:00Z',
          items: [
            {
              id: 501,
              product_id: 1,
              quantity: 2,
              product: { id: 1, name: 'Espresso', price: 3.0, stock: 8 },
            },
          ],
        },
      })

      const createOrderBtn = findButtonByText(renderer.root, 'Create Order')
      await act(async () => {
        await createOrderBtn.props.onClick()
        await flushPromises()
      })

      expect(mockApi.get).not.toHaveBeenCalledWith('/inventory/')
      expect(
        findAllMemo(renderer.root, ProductPickerRow)[0].props.product.stock
      ).toBe(8)
      // Sibling picker rows (#2 Latte & #3 Mocha) skipped re-rendering; only Product #1 rendered (stock update + cart reset)
      const numberInputRendersAfterCreate = inputRenderSpy.mock.calls.filter(
        ([props]) => props.type === 'number'
      )
      expect(numberInputRendersAfterCreate.length).toBeGreaterThan(0)
      expect(
        numberInputRendersAfterCreate.every(
          ([props]) => props.id === firstInputId
        )
      ).toBe(true)

      // 2. Cancel order returning authoritative OrderOut with restocked items[].product -> 0 GET /inventory calls
      mockApi.get.mockClear()
      resetAllSpies()

      mockApi.post.mockResolvedValueOnce({
        data: {
          id: 110,
          status: 'cancelled',
          created_at: '2026-01-10T15:00:00Z',
          items: [
            {
              id: 501,
              product_id: 1,
              quantity: 2,
              product: { id: 1, name: 'Espresso', price: 3.0, stock: 10 },
            },
          ],
        },
      })

      const cancelButtons = renderer.root
        .findAllByType('button')
        .filter((b) => getVisibleButtonText(b) === 'Cancel')
      await act(async () => {
        cancelButtons[0].props.onClick()
      })
      const confirmCancelOrderBtn = findButtonByText(
        renderer.root,
        'Cancel Order'
      )
      await act(async () => {
        await confirmCancelOrderBtn.props.onClick()
        await flushPromises()
      })

      expect(mockApi.post).toHaveBeenLastCalledWith('/orders/110/cancel')
      expect(mockApi.get).not.toHaveBeenCalledWith('/inventory/')
      expect(
        findAllMemo(renderer.root, ProductPickerRow)[0].props.product.stock
      ).toBe(10)
      const numberInputRendersAfterCancel = inputRenderSpy.mock.calls.filter(
        ([props]) => props.type === 'number'
      )
      expect(numberInputRendersAfterCancel).toHaveLength(1)

      // Consume the local cancel stock_update echo before testing remote stock_update
      await act(async () => {
        socketListeners['stock_update']?.forEach((cb) =>
          cb({
            updated: [{ id: 1, name: 'Espresso', price: 3.0, stock: 10 }],
            deleted_ids: [],
          })
        )
        await flushPromises()
      })

      // 3. Remote stock_update delta merges updated/new products and removes deleted_ids with 0 GET /inventory calls
      mockApi.get.mockClear()
      resetAllSpies()

      await act(async () => {
        socketListeners['stock_update']?.forEach((cb) =>
          cb({
            updated: [
              { id: 2, name: 'Latte', price: 4.5, stock: 16 },
              { id: 4, name: 'Cortado', price: 3.75, stock: 9 },
            ],
            deleted_ids: [3],
          })
        )
        await flushPromises()
      })

      expect(mockApi.get).not.toHaveBeenCalledWith('/inventory/')
      const updatedPickerRows = findAllMemo(renderer.root, ProductPickerRow)
      expect(updatedPickerRows.map((r) => r.props.product.id)).toEqual([1, 2])
      expect(updatedPickerRows[1].props.product.stock).toBe(16)
      // Unchanged Product #1 skipped re-rendering; only updated #2 rendered (unseen #4 is not appended to paginated picker)
      const remoteDeltaInputRenders = inputRenderSpy.mock.calls.filter(
        ([props]) => props.type === 'number'
      )
      expect(remoteDeltaInputRenders).toHaveLength(1)

      // 4. Legacy payload-less stock_update falls back to GET /inventory/
      mockApi.get.mockClear()
      await act(async () => {
        socketListeners['stock_update']?.forEach((cb) => cb())
        await flushPromises()
      })
      expect(mockApi.get).toHaveBeenCalledWith('/inventory/', {
        params: { limit: 20 },
        signal: expect.any(AbortSignal),
      })

      renderer.unmount()
    })

    test('standalone OrderCreator fallback posts to canonical /orders/', async () => {
      const onOrderCreated = jest.fn()
      mockApi.post.mockResolvedValueOnce({ data: { id: 120 } })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(
          <OrderCreator
            products={sampleProducts}
            onOrderCreated={onOrderCreated}
          />
        )
      })

      const pickerRows = findAllMemo(renderer.root, ProductPickerRow)
      await act(async () => {
        pickerRows[0]
          .findByType('input')
          .props.onChange({ target: { value: '2' } })
      })

      const createOrderBtn = findButtonByText(renderer.root, 'Create Order')
      await act(async () => {
        await createOrderBtn.props.onClick()
        await flushPromises()
      })

      expect(mockApi.post).toHaveBeenCalledWith('/orders/', {
        status: 'pending',
        items: [{ product_id: 1, quantity: 2 }],
      })
      expect(onOrderCreated).toHaveBeenCalledTimes(1)

      renderer.unmount()
    })

    test('advances orders inline with Start/Complete and reconciles order_updated socket events with echo suppression', async () => {
      setupOrdersApi()
      mockApi.put.mockImplementation(
        (
          url: string,
          _data: unknown,
          cfg?: { params?: { status?: string } }
        ) => {
          const id = Number(url.split('/').pop())
          const nextStatus = cfg?.params?.status ?? 'in_progress'
          return Promise.resolve({
            data: {
              id,
              status: nextStatus,
              created_at: '2026-01-10T10:00:00Z',
              total_price: 6.0,
              items: [],
            },
          })
        }
      )

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Orders />)
        await flushPromises()
      })

      // Click Start on pending order #101 -> PUT /orders/101?status=in_progress
      const startButtons = renderer.root
        .findAllByType('button')
        .filter((b) => getVisibleButtonText(b) === 'Start')
      expect(startButtons).toHaveLength(1)

      mockToast.mockClear()
      await act(async () => {
        await startButtons[0].props.onClick()
        await flushPromises()
      })
      expect(mockApi.put).toHaveBeenCalledWith('/orders/101', null, {
        params: { status: 'in_progress' },
      })
      expect(mockToast).toHaveBeenCalledWith({ title: 'Order started' })

      // Local order_updated echo is suppressed; remote order_updated updates row and toasts
      mockToast.mockClear()
      await act(async () => {
        socketListeners['order_updated']?.forEach((cb) =>
          cb({
            id: 101,
            status: 'in_progress',
            created_at: '2026-01-10T10:00:00Z',
            total_price: 6.0,
          })
        )
        await flushPromises()
      })
      expect(mockToast).not.toHaveBeenCalledWith({ title: 'Order updated' })

      await act(async () => {
        socketListeners['order_updated']?.forEach((cb) =>
          cb({
            id: 103,
            status: 'completed',
            created_at: '2026-01-10T12:00:00Z',
            total_price: 5.0,
          })
        )
        await flushPromises()
      })
      expect(mockToast).toHaveBeenCalledWith({ title: 'Order updated' })

      // Order #101 is now in_progress and exposes Complete
      const completeButtons = renderer.root
        .findAllByType('button')
        .filter((b) => getVisibleButtonText(b) === 'Complete')
      expect(completeButtons).toHaveLength(1)

      mockToast.mockClear()
      await act(async () => {
        await completeButtons[0].props.onClick()
        await flushPromises()
      })
      expect(mockApi.put).toHaveBeenLastCalledWith('/orders/101', null, {
        params: { status: 'completed' },
      })
      expect(mockToast).toHaveBeenCalledWith({ title: 'Order completed' })

      renderer.unmount()
    })
  })

  describe('Reports page', () => {
    const makeReports = (
      period: string,
      count: number,
      startId = 1,
      baseSales = 100
    ) =>
      Array.from({ length: count }, (_, idx) => ({
        id: startId + idx,
        report_type: period,
        total_sales: baseSales + idx * 12.5,
        created_at: `2026-11-${String(Math.min(28, idx + 1)).padStart(2, '0')}T12:00:00Z`,
      }))

    const getTextContent = (node: ReactTestInstance): string =>
      node.children
        .map((child) =>
          typeof child === 'string' ? child : getTextContent(child)
        )
        .join('')

    const triggerTablistKey = (root: ReactTestInstance, key: string) => {
      const tablistNode = root.findByProps({ role: 'tablist' })
      const tabNodes = tablistNode.findAll(
        (n) => n.type === 'button' && n.props.role === 'tab'
      )
      interface MockTab {
        focus: jest.Mock
        closest: (selector: string) => MockTablist | null
        getAttribute: (attr: string) => string | null
      }
      interface MockTablist {
        querySelectorAll?: () => MockTab[]
        ownerDocument?: { activeElement: MockTab }
      }
      const mockTablist: MockTablist = {}
      const mockTabs = tabNodes.map((n) => ({
        focus: jest.fn(),
        closest: (selector: string) =>
          selector === '[role="tablist]' || selector === '[role="tablist"]'
            ? mockTablist
            : null,
        getAttribute: (attr: string) => {
          if (attr === 'aria-selected')
            return String(Boolean(n.props['aria-selected']))
          if (attr === 'aria-disabled')
            return String(Boolean(n.props['aria-disabled']))
          if (attr === 'data-value') return n.props['data-value'] ?? null
          return n.props[attr] ?? null
        },
      }))
      mockTablist.querySelectorAll = () => mockTabs
      const activeIdx = tabNodes.findIndex(
        (n) => n.props['aria-selected'] === true
      )
      const activeTabMock = mockTabs[activeIdx >= 0 ? activeIdx : 0]
      mockTablist.ownerDocument = { activeElement: activeTabMock }
      tablistNode.props.onKeyDown({
        key,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        defaultPrevented: false,
        preventDefault: jest.fn(),
        currentTarget: mockTablist,
        target: {
          closest: (selector: string) =>
            selector === '[role="tab"]' ? activeTabMock : null,
        },
      })
    }

    test('retains cached slices per tab and skips refetching when loadedPage === page', async () => {
      const dailyPage1 = makeReports('daily', 20, 1, 150)
      const weeklyPage1 = makeReports('weekly', 3, 201, 900)

      mockApi.get.mockImplementation((url: string) => {
        if (url === '/reports/daily') {
          return Promise.resolve({
            data: dailyPage1,
            headers: { 'x-has-more': 'true' },
          })
        }
        if (url === '/reports/weekly') {
          return Promise.resolve({
            data: weeklyPage1,
            headers: { 'x-has-more': 'false' },
          })
        }
        return Promise.resolve({ data: [], headers: { 'x-has-more': 'false' } })
      })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Reports />)
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenCalledTimes(1)
      expect(mockApi.get).toHaveBeenLastCalledWith(
        '/reports/daily',
        expect.objectContaining({
          params: { limit: 20 },
          signal: expect.any(AbortSignal),
        })
      )

      const getReportRows = (root: ReactTestInstance) => {
        const tables = root.findAllByType('table')
        if (tables.length === 0) return []
        return tables[0].findByType('tbody').findAllByType('tr')
      }

      const getReportRowCells = (row: ReactTestInstance) => {
        const rowHeader = row.findByType('th')
        const dataCells = row.findAllByType('td')
        return {
          reportType: getTextContent(rowHeader),
          period: getTextContent(dataCells[0]),
          totalSales: getTextContent(dataCells[1]),
        }
      }

      // Active panel renders semantic Table markup and enables Next when x-has-more is true
      expect(renderer.root.findAllByType('ul')).toHaveLength(0)
      const dailyTable = renderer.root.findByType('table')
      expect(getTextContent(dailyTable.findByType('caption'))).toBe(
        'daily sales reports'
      )
      const headerTexts = dailyTable
        .findByType('thead')
        .findAllByType('th')
        .map((th) => getTextContent(th))
      expect(headerTexts).toEqual(['Report Type', 'Period', 'Total Sales'])

      const dailyRows = getReportRows(renderer.root)
      expect(dailyRows).toHaveLength(20)
      expect(getReportRowCells(dailyRows[0])).toEqual({
        reportType: 'DAILY',
        period: formatReportDate(dailyPage1[0].created_at, 'daily'),
        totalSales: '$150.00',
      })
      expect(findButtonByText(renderer.root, 'Previous').props.disabled).toBe(
        true
      )
      expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(false)

      // Switch to Weekly -> fetches /reports/weekly once
      const weeklyTab = findButtonByText(renderer.root, 'Weekly')
      await act(async () => {
        weeklyTab.props.onClick({})
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenCalledTimes(2)
      expect(mockApi.get).toHaveBeenLastCalledWith(
        '/reports/weekly',
        expect.objectContaining({
          params: { limit: 20 },
          signal: expect.any(AbortSignal),
        })
      )
      const weeklyRows = getReportRows(renderer.root)
      expect(weeklyRows).toHaveLength(3)
      expect(getReportRowCells(weeklyRows[0])).toEqual({
        reportType: 'WEEKLY',
        period: formatReportDate(weeklyPage1[0].created_at, 'weekly'),
        totalSales: '$900.00',
      })
      expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(true)

      // Switch back to Daily -> skips network request and restores cached Daily slice
      const dailyTab = findButtonByText(renderer.root, 'Daily')
      await act(async () => {
        dailyTab.props.onClick({})
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenCalledTimes(2)
      const restoredDailyRows = getReportRows(renderer.root)
      expect(restoredDailyRows).toHaveLength(20)
      expect(getReportRowCells(restoredDailyRows[0])).toEqual({
        reportType: 'DAILY',
        period: formatReportDate(dailyPage1[0].created_at, 'daily'),
        totalSales: '$150.00',
      })
      expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(false)

      renderer.unmount()
    })

    test('pages with Previous and Next and preserves each tab page across tab switches', async () => {
      const dailyPage1 = makeReports('daily', 20, 1, 100)
      const dailyPage2 = makeReports('daily', 5, 21, 400)
      const monthlyPage1 = makeReports('monthly', 2, 301, 3200)

      mockApi.get.mockImplementation(
        (url: string, cfg?: { params?: { before_date?: string } }) => {
          if (url === '/reports/daily') {
            if (cfg?.params?.before_date === '2026-04-10') {
              return Promise.resolve({
                data: dailyPage2,
                headers: { 'x-has-more': 'false' },
              })
            }
            return Promise.resolve({
              data: dailyPage1,
              headers: {
                'x-has-more': 'true',
                'x-next-cursor': '2026-04-10',
              },
            })
          }
          if (url === '/reports/monthly') {
            return Promise.resolve({
              data: monthlyPage1,
              headers: { 'x-has-more': 'false' },
            })
          }
          return Promise.resolve({
            data: [],
            headers: { 'x-has-more': 'false' },
          })
        }
      )

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Reports />)
        await flushPromises()
      })

      // Advance Daily to page 2
      await act(async () => {
        findButtonByText(renderer.root, 'Next').props.onClick()
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenLastCalledWith(
        '/reports/daily',
        expect.objectContaining({
          params: { limit: 20, before_date: '2026-04-10' },
          signal: expect.any(AbortSignal),
        })
      )
      const page2Rows = renderer.root
        .findByType('table')
        .findByType('tbody')
        .findAllByType('tr')
      expect(page2Rows).toHaveLength(5)
      expect(getTextContent(page2Rows[0].findByType('th'))).toBe('DAILY')
      expect(getTextContent(page2Rows[0].findAllByType('td')[0])).toBe(
        formatReportDate(dailyPage2[0].created_at, 'daily')
      )
      expect(getTextContent(page2Rows[0].findAllByType('td')[1])).toBe(
        '$400.00'
      )
      expect(findButtonByText(renderer.root, 'Previous').props.disabled).toBe(
        false
      )
      expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(true)

      // Switch to Monthly and back to Daily -> Daily stays on cached Page 2 without refetching
      await act(async () => {
        findButtonByText(renderer.root, 'Monthly').props.onClick({})
        await flushPromises()
      })
      expect(mockApi.get).toHaveBeenCalledTimes(3)

      mockApi.get.mockClear()
      await act(async () => {
        findButtonByText(renderer.root, 'Daily').props.onClick({})
        await flushPromises()
      })
      expect(mockApi.get).not.toHaveBeenCalled()
      expect(
        renderer.root
          .findByType('table')
          .findByType('tbody')
          .findAllByType('tr')
      ).toHaveLength(5)
      expect(findButtonByText(renderer.root, 'Previous').props.disabled).toBe(
        false
      )
      expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(true)

      // Navigate Previous on Daily -> fetches page 1 (no before_date)
      await act(async () => {
        findButtonByText(renderer.root, 'Previous').props.onClick()
        await flushPromises()
      })
      expect(mockApi.get).toHaveBeenCalledTimes(1)
      expect(mockApi.get).toHaveBeenLastCalledWith(
        '/reports/daily',
        expect.objectContaining({
          params: { limit: 20 },
          signal: expect.any(AbortSignal),
        })
      )
      expect(
        renderer.root
          .findByType('table')
          .findByType('tbody')
          .findAllByType('tr')
      ).toHaveLength(20)
      expect(findButtonByText(renderer.root, 'Previous').props.disabled).toBe(
        true
      )
      expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(false)

      renderer.unmount()
    })

    test('aborts superseded requests on rapid Arrow/Home/End keypresses without treating canceled promises as load errors', async () => {
      type PendingCall = {
        url: string
        signal: AbortSignal
        resolve: (val: unknown) => void
        reject: (err: unknown) => void
      }
      const pendingCalls: PendingCall[] = []

      mockApi.get.mockImplementation(
        (url: string, cfg?: { signal?: AbortSignal }) => {
          return new Promise((resolve, reject) => {
            pendingCalls.push({
              url,
              signal: cfg!.signal!,
              resolve,
              reject,
            })
          })
        }
      )

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Reports />)
      })

      expect(pendingCalls).toHaveLength(1)
      expect(pendingCalls[0].url).toBe('/reports/daily')
      expect(pendingCalls[0].signal.aborted).toBe(false)

      // Rapid keyboard navigation: ArrowRight (weekly) -> End (monthly) -> Home (daily) -> ArrowLeft (monthly)
      await act(async () => {
        triggerTablistKey(renderer.root, 'ArrowRight')
      })
      expect(pendingCalls[0].signal.aborted).toBe(true)
      expect(pendingCalls[1].url).toBe('/reports/weekly')
      expect(pendingCalls[1].signal.aborted).toBe(false)

      await act(async () => {
        triggerTablistKey(renderer.root, 'End')
      })
      expect(pendingCalls[1].signal.aborted).toBe(true)
      expect(pendingCalls[2].url).toBe('/reports/monthly')

      await act(async () => {
        triggerTablistKey(renderer.root, 'Home')
      })
      expect(pendingCalls[2].signal.aborted).toBe(true)
      expect(pendingCalls[3].url).toBe('/reports/daily')

      await act(async () => {
        triggerTablistKey(renderer.root, 'ArrowLeft')
      })
      expect(pendingCalls[3].signal.aborted).toBe(true)
      expect(pendingCalls[4].url).toBe('/reports/monthly')
      expect(pendingCalls[4].signal.aborted).toBe(false)

      // Canceled rejections and stale out-of-order resolutions do not show error toasts or overwrite state
      await act(async () => {
        pendingCalls[0].reject({ name: 'CanceledError', code: 'ERR_CANCELED' })
        pendingCalls[1].reject(
          Object.assign(new Error('The operation was aborted.'), {
            name: 'AbortError',
          })
        )
        pendingCalls[2].resolve({
          data: [{ id: 999, report_type: 'monthly', total_sales: 9999 }],
          headers: { 'x-has-more': 'false' },
        })
        pendingCalls[3].resolve({
          data: [{ id: 888, report_type: 'daily', total_sales: 8888 }],
          headers: { 'x-has-more': 'false' },
        })
        await flushPromises()
      })

      expect(mockToast).not.toHaveBeenCalled()
      expect(renderer.root.findAllByType('table')).toHaveLength(0)

      // Final in-flight Monthly request resolves cleanly
      await act(async () => {
        pendingCalls[4].resolve({
          data: [
            {
              id: 501,
              report_type: 'monthly',
              total_sales: 3600,
              created_at: '2026-11-01T00:00:00Z',
            },
          ],
          headers: { 'x-has-more': 'false' },
        })
        await flushPromises()
      })

      expect(mockToast).not.toHaveBeenCalled()
      expect(pendingCalls[4].signal.aborted).toBe(false)
      const rows = renderer.root
        .findByType('table')
        .findByType('tbody')
        .findAllByType('tr')
      expect(rows).toHaveLength(1)
      expect(getTextContent(rows[0].findByType('th'))).toBe('MONTHLY')
      expect(getTextContent(rows[0].findAllByType('td')[0])).toBe(
        formatReportDate('2026-11-01T00:00:00Z', 'monthly')
      )
      expect(getTextContent(rows[0].findAllByType('td')[1])).toBe('$3600.00')

      renderer.unmount()
    })

    test('announces pagination status politely and formats missing currency and period fallbacks', async () => {
      mockApi.get.mockResolvedValue({
        data: [
          {
            id: 701,
            report_type: 'daily',
            total_sales: null,
          },
          {
            id: 702,
            report_type: 'daily',
            total_sales: Number.NaN,
            created_at: '2026-12-10T00:00:00Z',
          },
        ],
        headers: { 'x-has-more': 'false' },
      })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Reports />)
        await flushPromises()
      })

      const statusRegions = renderer.root.findAll(
        (node) =>
          node.type === 'div' &&
          node.props.role === 'status' &&
          node.props['aria-live'] === 'polite'
      )
      const paginationStatus = statusRegions.find((node) =>
        getTextContent(node).includes('Page 1 · Showing 2 reports')
      )
      expect(paginationStatus).toBeDefined()

      const rows = renderer.root
        .findByType('table')
        .findByType('tbody')
        .findAllByType('tr')
      expect(rows).toHaveLength(2)

      expect(getTextContent(rows[0].findByType('th'))).toBe('DAILY')
      expect(rows[0].findByType('th').props['data-label']).toBe('Report Type')
      expect(getTextContent(rows[0].findAllByType('td')[0])).toBe('-')
      expect(rows[0].findAllByType('td')[0].props['data-label']).toBe('Period')
      expect(getTextContent(rows[0].findAllByType('td')[1])).toBe('$0.00')
      expect(rows[0].findAllByType('td')[1].props['data-label']).toBe(
        'Total Sales'
      )

      expect(getTextContent(rows[1].findAllByType('td')[0])).toBe(
        formatReportDate('2026-12-10T00:00:00Z', 'daily')
      )
      expect(getTextContent(rows[1].findAllByType('td')[1])).toBe('$0.00')

      renderer.unmount()
    })

    test('hands off focus when Next or Previous pagination button becomes disabled', async () => {
      const page1Reports = makeReports('daily', 2, 1, 100)
      const page2Reports = makeReports('daily', 1, 3, 250)
      let page1HasMore = true

      mockApi.get.mockImplementation(
        (url: string, cfg?: { params?: { before_date?: string } }) => {
          if (url === '/reports/daily') {
            if (cfg?.params?.before_date === '2026-04-10') {
              return Promise.resolve({
                data: page2Reports,
                headers: { 'x-has-more': 'false' },
              })
            }
            return Promise.resolve({
              data: page1Reports,
              headers: page1HasMore
                ? { 'x-has-more': 'true', 'x-next-cursor': '2026-04-10' }
                : { 'x-has-more': 'false' },
            })
          }
          return Promise.resolve({
            data: [],
            headers: { 'x-has-more': 'false' },
          })
        }
      )

      type MockDomEl = {
        tagName: string
        id?: string
        isConnected: boolean
        hidden: boolean
        disabled: boolean
        ownerDocument: MockDoc
        focus: jest.Mock
        hasAttribute: (name: string) => boolean
        getAttribute: (name: string) => string | null
      }
      type MockDoc = {
        activeElement: MockDomEl | null
        body: object
        documentElement: object
        querySelector: (selector: string) => MockDomEl | null
      }

      const mockDoc: MockDoc = {
        activeElement: null,
        body: {},
        documentElement: {},
        querySelector: () => null,
      }
      const mockNodes = new Map<string, MockDomEl>()
      let renderer!: TestRenderer.ReactTestRenderer

      const makeMockEl = (
        key: string,
        tagName: string,
        opts: { id?: string; hasTabIndex?: boolean; buttonLabel?: string } = {}
      ): MockDomEl => {
        const el: MockDomEl = {
          tagName,
          id: opts.id,
          isConnected: true,
          hidden: false,
          get disabled() {
            if (!opts.buttonLabel || !renderer) return false
            try {
              return Boolean(
                findButtonByText(renderer.root, opts.buttonLabel).props.disabled
              )
            } catch {
              return true
            }
          },
          ownerDocument: mockDoc,
          focus: jest.fn(() => {
            mockDoc.activeElement = el
          }),
          hasAttribute: (name: string) => {
            if (name === 'tabindex') return Boolean(opts.hasTabIndex)
            if (name === 'disabled') return el.disabled
            return false
          },
          getAttribute: (name: string) => {
            if (name === 'tabindex' && opts.hasTabIndex) return '-1'
            return null
          },
        }
        mockNodes.set(key, el)
        return el
      }

      mockDoc.querySelector = (selector: string) =>
        selector === '#reports-heading'
          ? (mockNodes.get('heading') ?? null)
          : null

      const globalWithDoc = globalThis as Omit<
        typeof globalThis,
        'document'
      > & {
        document?: unknown
      }
      const prevDocument = globalWithDoc.document
      globalWithDoc.document = mockDoc

      try {
        await act(async () => {
          renderer = TestRenderer.create(<Reports />, {
            createNodeMock: (element) => {
              if (
                element.type === 'h1' &&
                element.props.id === 'reports-heading'
              ) {
                return makeMockEl('heading', 'H1', {
                  id: 'reports-heading',
                  hasTabIndex: element.props.tabIndex !== undefined,
                })
              }
              if (element.type === 'button') {
                const text = Array.isArray(element.props.children)
                  ? element.props.children.join('')
                  : String(element.props.children ?? '')
                if (text.includes('Previous')) {
                  return makeMockEl('prev', 'BUTTON', {
                    buttonLabel: 'Previous',
                  })
                }
                if (text.includes('Next')) {
                  return makeMockEl('next', 'BUTTON', { buttonLabel: 'Next' })
                }
              }
              return null
            },
          })
          await flushPromises()
        })

        const headingEl = mockNodes.get('heading')!
        const prevEl = mockNodes.get('prev')!
        const nextEl = mockNodes.get('next')!

        // Focused Next becomes disabled on page 2 -> hands off focus to Previous
        nextEl.focus()
        expect(mockDoc.activeElement).toBe(nextEl)
        await act(async () => {
          findButtonByText(renderer.root, 'Next').props.onClick()
          await flushPromises()
        })
        expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(
          true
        )
        expect(mockDoc.activeElement).toBe(prevEl)

        // Focused Previous becomes disabled on page 1 -> hands off focus to Next when enabled
        await act(async () => {
          findButtonByText(renderer.root, 'Previous').props.onClick()
          await flushPromises()
        })
        expect(findButtonByText(renderer.root, 'Previous').props.disabled).toBe(
          true
        )
        expect(mockDoc.activeElement).toBe(nextEl)

        // Advance to page 2 again, then return to page 1 when hasMore is now false -> falls back to Sales Reports heading
        await act(async () => {
          findButtonByText(renderer.root, 'Next').props.onClick()
          await flushPromises()
        })
        expect(mockDoc.activeElement).toBe(prevEl)

        page1HasMore = false
        await act(async () => {
          findButtonByText(renderer.root, 'Previous').props.onClick()
          await flushPromises()
        })
        expect(findButtonByText(renderer.root, 'Previous').props.disabled).toBe(
          true
        )
        expect(findButtonByText(renderer.root, 'Next').props.disabled).toBe(
          true
        )
        expect(mockDoc.activeElement).toBe(headingEl)

        renderer.unmount()
      } finally {
        if (prevDocument === undefined) {
          delete globalWithDoc.document
        } else {
          globalWithDoc.document = prevDocument
        }
      }
    })

    test('issues zero requests when unauthenticated', async () => {
      currentAuthUser = null

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Reports />)
        await flushPromises()
      })

      expect(renderer.toJSON()).toBeNull()
      expect(mockApi.get).not.toHaveBeenCalled()

      renderer.unmount()
    })
  })

  describe('Staff non-manager persona protections', () => {
    test('renders read-only Inventory catalog without CreateProductForm or Save/Delete controls and syncs stock_update events', async () => {
      currentAuthUser = {
        exp: 4102444800,
        sub: 'staff',
        user_id: 2,
        is_manager: false,
      }
      mockApi.get.mockResolvedValue({
        data: [
          { id: 1, name: 'Espresso', price: 3.0, stock: 10 },
          { id: 2, name: 'Latte', price: 4.5, stock: 20 },
        ],
      })

      let renderer!: TestRenderer.ReactTestRenderer
      await act(async () => {
        renderer = TestRenderer.create(<Inventory />)
        await flushPromises()
      })

      expect(mockApi.get).toHaveBeenCalledWith('/inventory/', {
        params: { limit: 20 },
        signal: expect.any(AbortSignal),
      })
      expect(findAllMemo(renderer.root, CreateProductForm)).toHaveLength(0)
      expect(findAllMemo(renderer.root, ProductRow)).toHaveLength(0)
      expect(
        renderer.root
          .findAllByType('input')
          .filter((i) => i.props.type !== 'search')
      ).toHaveLength(0)
      expect(
        renderer.root
          .findAllByType('button')
          .filter(
            (b) =>
              getVisibleButtonText(b) !== 'Previous' &&
              getVisibleButtonText(b) !== 'Next'
          )
      ).toHaveLength(0)

      const readOnlyRows = findAllMemo(renderer.root, ReadOnlyProductRow)
      expect(readOnlyRows).toHaveLength(2)

      const rowTexts = readOnlyRows.map((row) =>
        row
          .findAllByType('span')
          .map((s) => s.children.join(''))
          .join(' ')
      )
      expect(rowTexts).toEqual([
        'Espresso $3.00 · Stock: 10',
        'Latte $4.50 · Stock: 20',
      ])

      // Live stock_update delta updates read-only stock count without re-fetching GET /inventory
      mockApi.get.mockClear()
      await act(async () => {
        socketListeners['stock_update']?.forEach((cb) =>
          cb({
            updated: [{ id: 1, name: 'Espresso', price: 3.25, stock: 7 }],
            deleted_ids: [],
          })
        )
        await flushPromises()
      })

      expect(mockApi.get).not.toHaveBeenCalled()
      const updatedRows = findAllMemo(renderer.root, ReadOnlyProductRow)
      const firstRowText = updatedRows[0]
        .findAllByType('span')
        .map((s) => s.children.join(''))
        .join(' ')
      expect(firstRowText).toBe('Espresso $3.25 · Stock: 7')

      renderer.unmount()
    })

    test('redirects staff from Dashboard, Reports, and Users to /orders before firing manager API calls and hides CreateUserForm', async () => {
      currentAuthUser = {
        exp: 4102444800,
        sub: 'staff',
        user_id: 2,
        is_manager: false,
      }

      for (const Comp of [Dashboard, Reports, Users]) {
        mockApi.get.mockClear()
        mockRouterPush.mockClear()

        let renderer!: TestRenderer.ReactTestRenderer
        await act(async () => {
          renderer = TestRenderer.create(<Comp />)
          await flushPromises()
        })

        expect(renderer.toJSON()).toBeNull()
        expect(findAllMemo(renderer.root, CreateUserForm)).toHaveLength(0)
        expect(mockApi.get).not.toHaveBeenCalled()
        expect(mockRouterPush).toHaveBeenCalledTimes(1)
        expect(mockRouterPush).toHaveBeenCalledWith('/orders')

        renderer.unmount()
      }
    })
  })
})
