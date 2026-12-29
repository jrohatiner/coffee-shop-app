import assert from 'node:assert/strict'
import React from 'react'
import TestRenderer, { act, ReactTestInstance } from 'react-test-renderer'
import Button from '../components/ui/Button'
import { useSubmitGuard } from '../hooks/useSubmitGuard'
import { validatePrice, validateStock } from '../lib/validation'
import { getApiErrorDetail } from '../types/api'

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
    pathname: '/orders',
    query: {},
    push: mockRouterPush,
  }),
}))

const mockSetAuthToken = jest.fn()
const mockUser = {
  exp: 4102444800,
  sub: 'manager',
  user_id: 1,
  is_manager: true,
}
jest.mock('../hooks/useAuth', () => ({
  useAuth: () => mockUser,
  useAuthUser: () => mockUser,
  setAuthToken: (...args: unknown[]) => mockSetAuthToken(...args),
  clearAuthToken: jest.fn(),
}))

jest.mock('../hooks/useSocket', () => ({
  useSocket: () => ({ current: null }),
  useSocketStatus: () => ({
    status: 'connected',
    reconnectNow: () => {},
  }),
}))

import Login from '../pages/login'
import { OrderCreator, ProductOrderRow } from '../pages/orders'
import { CreateProductForm, ProductRow } from '../pages/inventory'
import { CreateUserForm } from '../pages/users'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function getText(node: ReactTestInstance | string | number | null): string {
  if (node == null) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  return node.children
    .map((child) =>
      typeof child === 'string' || typeof child === 'number'
        ? String(child)
        : getText(child)
    )
    .join('')
}

function findButton(
  root: ReactTestInstance,
  matcher: string | RegExp
): ReactTestInstance {
  const buttons = root.findAllByType('button')
  const found = buttons.find((b) => {
    const text = getText(b).trim()
    return typeof matcher === 'string' ? text === matcher : matcher.test(text)
  })
  if (!found) {
    throw new Error(
      `Button matching ${String(matcher)} not found among: ${buttons
        .map((b) => JSON.stringify(getText(b).trim()))
        .join(', ')}`
    )
  }
  return found
}

describe('useSubmitGuard hook', () => {
  it('blocks synchronous double-invocation and resets isSubmitting on resolve and reject', async () => {
    const calls: number[] = []
    let guardRun!: <T>(fn: () => Promise<T>) => Promise<T | undefined>
    let latestSubmitting = false

    function Harness() {
      const { isSubmitting, run } = useSubmitGuard()
      guardRun = run
      latestSubmitting = isSubmitting
      return (
        <span data-submitting={String(isSubmitting)}>
          {isSubmitting ? 'busy' : 'idle'}
        </span>
      )
    }

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(<Harness />)
    })
    assert.equal(latestSubmitting, false)

    const d1 = createDeferred<string>()
    let p1!: Promise<string | undefined>
    let p2!: Promise<string | undefined>
    act(() => {
      p1 = guardRun(async () => {
        calls.push(1)
        return d1.promise
      })
      p2 = guardRun(async () => {
        calls.push(2)
        return 'second'
      })
    })

    assert.deepEqual(calls, [1])
    assert.equal(latestSubmitting, true)
    assert.equal(await p2, undefined)

    await act(async () => {
      d1.resolve('done')
      await p1
    })
    assert.equal(latestSubmitting, false)

    // Also resets after rejection
    const d2 = createDeferred<string>()
    let errCaught: unknown = null
    act(() => {
      guardRun(async () => d2.promise).catch((e) => {
        errCaught = e
      })
    })
    assert.equal(latestSubmitting, true)

    await act(async () => {
      d2.reject(new Error('boom'))
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(latestSubmitting, false)
    assert.ok(errCaught instanceof Error)
    assert.equal(errCaught.message, 'boom')

    renderer.unmount()
  })
})

describe('Button loading state', () => {
  it('sets disabled, aria-busy, and loadingText when isLoading is true', () => {
    const renderer = TestRenderer.create(
      <div>
        <Button isLoading loadingText="Saving...">
          Save
        </Button>
        <Button isLoading>Submit</Button>
        <Button>Idle</Button>
      </div>
    )
    const [loadingWithLabel, loadingDefault, idle] =
      renderer.root.findAllByType('button')

    assert.equal(loadingWithLabel.props.disabled, true)
    assert.equal(loadingWithLabel.props['aria-busy'], 'true')
    assert.equal(getText(loadingWithLabel), 'Saving...')

    assert.equal(loadingDefault.props.disabled, true)
    assert.equal(loadingDefault.props['aria-busy'], 'true')
    assert.equal(getText(loadingDefault), 'Submit')

    assert.equal(idle.props.disabled, false)
    assert.equal(idle.props['aria-busy'], undefined)
    assert.equal(getText(idle), 'Idle')

    renderer.unmount()
  })
})

describe('getApiErrorDetail FastAPI 422 parsing', () => {
  it('parses array-shaped FastAPI 422 detail payloads into concise field messages', () => {
    const err = {
      response: {
        status: 422,
        data: {
          detail: [
            {
              loc: ['body', 'price'],
              msg: 'Input should be greater than or equal to 0',
              type: 'greater_than_equal',
            },
            {
              loc: ['body', 'items', 0, 'quantity'],
              msg: 'Input should be greater than or equal to 1',
              type: 'greater_than_equal',
            },
            {
              loc: ['body', 'price'],
              msg: 'Input should be greater than or equal to 0',
              type: 'greater_than_equal',
            },
          ],
        },
      },
    }

    assert.equal(
      getApiErrorDetail(err, 'Fallback error'),
      'price: Input should be greater than or equal to 0; items.0.quantity: Input should be greater than or equal to 1'
    )
  })

  it('preserves string detail and falls back on empty array or missing detail', () => {
    assert.equal(
      getApiErrorDetail(
        { response: { data: { detail: 'Insufficient stock' } } },
        'Fallback'
      ),
      'Insufficient stock'
    )
    assert.equal(
      getApiErrorDetail({ response: { data: { detail: [] } } }, 'Fallback'),
      'Fallback'
    )
    assert.equal(
      getApiErrorDetail(new Error('network'), 'Fallback'),
      'Fallback'
    )
  })
})

describe('Numeric validators (validatePrice and validateStock)', () => {
  it('validates price as non-empty finite non-negative decimal', () => {
    assert.deepEqual(validatePrice('0'), { valid: true, value: 0 })
    assert.deepEqual(validatePrice('4.75'), { valid: true, value: 4.75 })
    assert.equal(validatePrice('').valid, false)
    assert.equal(validatePrice('   ').valid, false)
    assert.equal(validatePrice('abc').valid, false)
    assert.equal(validatePrice('-0.01').valid, false)
    assert.equal(validatePrice('Infinity').valid, false)
  })

  it('validates stock as non-empty finite non-negative integer', () => {
    assert.deepEqual(validateStock('0'), { valid: true, value: 0 })
    assert.deepEqual(validateStock('25'), { valid: true, value: 25 })
    assert.equal(validateStock('').valid, false)
    assert.equal(validateStock('   ').valid, false)
    assert.equal(validateStock('abc').valid, false)
    assert.equal(validateStock('-1').valid, false)
    assert.equal(validateStock('2.5').valid, false)
  })
})

describe('Form submit guards, stock-bounded picker, and numeric validation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('Login: guards against rapid double-submit, shows Signing in..., and parses 422 array errors', async () => {
    const deferred = createDeferred<{ data: { access_token: string } }>()
    mockApi.post.mockImplementationOnce(() => deferred.promise)

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(<Login />)
    })

    const [usernameInput, passwordInput] = renderer.root.findAllByType('input')
    const form = renderer.root.findByType('form')

    act(() => {
      usernameInput.props.onChange({ target: { value: 'alice' } })
      passwordInput.props.onChange({ target: { value: 'secret' } })
    })

    // Fire two rapid submits in the same tick
    act(() => {
      form.props.onSubmit({ preventDefault: () => {} })
      form.props.onSubmit({ preventDefault: () => {} })
    })

    assert.equal(mockApi.post.mock.calls.length, 1)
    const submitBtn = findButton(renderer.root, 'Signing in...')
    assert.equal(submitBtn.props.disabled, true)
    assert.equal(submitBtn.props['aria-busy'], 'true')

    // Reject with FastAPI 422 array payload
    await act(async () => {
      deferred.reject({
        response: {
          status: 422,
          data: {
            detail: [{ loc: ['body', 'username'], msg: 'Field required' }],
          },
        },
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    const alert = renderer.root.find(
      (n) => n.type === 'div' && n.props?.role === 'alert'
    )
    assert.match(getText(alert), /username: Field required/)
    const restoredBtn = findButton(renderer.root, 'Sign in')
    assert.equal(restoredBtn.props.disabled, false)

    renderer.unmount()
  })

  it('ProductOrderRow & OrderCreator: disables out-of-stock rows, sets max, validates live stock drop, and guards double-click', async () => {
    const products = [
      { id: 1, name: 'Espresso', price: 3.5, stock: 3 },
      { id: 2, name: 'Cold Brew', price: 4.0, stock: 0 },
    ]
    const onOrderCreated = jest.fn()

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <OrderCreator products={products} onOrderCreated={onOrderCreated} />
      )
    })

    const inputs = renderer.root.findAllByType('input')
    const espressoQty = inputs[0]
    const coldBrewQty = inputs[1]

    // Out-of-stock row is disabled and shows Out of stock label
    assert.equal(coldBrewQty.props.disabled, true)
    assert.equal(coldBrewQty.props.max, 0)
    assert.match(getText(renderer.root), /Out of stock/)

    // In-stock row enforces max={product.stock}
    assert.equal(espressoQty.props.disabled, false)
    assert.equal(espressoQty.props.max, 3)
    assert.match(getText(renderer.root), /stock 3/)

    // Set cart quantity to 3
    act(() => {
      espressoQty.props.onChange({ target: { value: '3' } })
    })

    // Simulate live socket stock drop from 3 to 1 while cart still has 3
    const updatedProducts = [
      { id: 1, name: 'Espresso', price: 3.5, stock: 1 },
      { id: 2, name: 'Cold Brew', price: 4.0, stock: 0 },
    ]
    act(() => {
      renderer.update(
        <OrderCreator
          products={updatedProducts}
          onOrderCreated={onOrderCreated}
        />
      )
    })

    // Inline row warning is displayed
    assert.match(getText(renderer.root), /Only 1 available\./)

    // Clicking Create Order is blocked client-side before calling API
    const createBtn = findButton(renderer.root, 'Create Order')
    await act(async () => {
      await createBtn.props.onClick()
    })
    assert.equal(mockApi.post.mock.calls.length, 0)
    const alert = renderer.root.find(
      (n) => n.type === 'div' && n.props?.role === 'alert'
    )
    assert.match(
      getText(alert),
      /Insufficient stock for Espresso\. Available: 1, requested: 3\./
    )

    // Reduce quantity to 1 and test rapid double-click guard
    const updatedEspressoQty = renderer.root.findAllByType('input')[0]
    act(() => {
      updatedEspressoQty.props.onChange({ target: { value: '1' } })
    })

    const deferred = createDeferred<{
      data: { id: number; status: string; items: unknown[] }
    }>()
    mockApi.post.mockImplementationOnce(() => deferred.promise)

    const readyCreateBtn = findButton(renderer.root, 'Create Order')
    act(() => {
      readyCreateBtn.props.onClick()
      readyCreateBtn.props.onClick()
    })

    assert.equal(mockApi.post.mock.calls.length, 1)
    const pendingBtn = findButton(renderer.root, 'Creating Order...')
    assert.equal(pendingBtn.props.disabled, true)
    assert.equal(pendingBtn.props['aria-busy'], 'true')

    await act(async () => {
      deferred.resolve({
        data: { id: 99, status: 'pending', items: [] },
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    assert.equal(onOrderCreated.mock.calls.length, 1)
    renderer.unmount()

    // Direct ProductOrderRow check with stock === 0
    const rowRenderer = TestRenderer.create(
      <ProductOrderRow
        product={{ id: 5, name: 'Matcha', price: 5, stock: 0 }}
        quantity={0}
        onChangeQty={jest.fn()}
      />
    )
    assert.equal(rowRenderer.root.findByType('input').props.disabled, true)
    assert.match(getText(rowRenderer.root), /Out of stock/)
    rowRenderer.unmount()
  })

  it('CreateProductForm: rejects blank/invalid/negative price & stock without silent zero coercion, and guards double-click', async () => {
    const onCreated = jest.fn()
    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <CreateProductForm onCreated={onCreated} />
      )
    })

    const [nameInput, priceInput, stockInput] =
      renderer.root.findAllByType('input')
    const addBtn = findButton(renderer.root, 'Add Product')

    // Name filled, price and stock blank -> rejected, zero API calls
    act(() => {
      nameInput.props.onChange({ target: { value: 'Latte' } })
    })
    await act(async () => {
      await addBtn.props.onClick()
    })
    assert.equal(mockApi.post.mock.calls.length, 0)
    assert.equal(
      renderer.root.findAllByType('input')[1].props['aria-invalid'],
      'true'
    )
    assert.equal(
      renderer.root.findAllByType('input')[2].props['aria-invalid'],
      'true'
    )

    // Negative price and fractional stock -> rejected
    act(() => {
      priceInput.props.onChange({ target: { value: '-2.50' } })
      stockInput.props.onChange({ target: { value: '1.5' } })
    })
    await act(async () => {
      await addBtn.props.onClick()
    })
    assert.equal(mockApi.post.mock.calls.length, 0)

    // Valid values + rapid double-click -> single POST, Adding Product...
    act(() => {
      priceInput.props.onChange({ target: { value: '4.50' } })
      stockInput.props.onChange({ target: { value: '12' } })
    })

    const deferred = createDeferred<{
      data: { id: number; name: string; price: number; stock: number }
    }>()
    mockApi.post.mockImplementationOnce(() => deferred.promise)

    const readyAddBtn = findButton(renderer.root, 'Add Product')
    act(() => {
      readyAddBtn.props.onClick()
      readyAddBtn.props.onClick()
    })

    assert.equal(mockApi.post.mock.calls.length, 1)
    const pendingBtn = findButton(renderer.root, 'Adding Product...')
    assert.equal(pendingBtn.props.disabled, true)
    assert.equal(pendingBtn.props['aria-busy'], 'true')

    await act(async () => {
      deferred.resolve({
        data: { id: 10, name: 'Latte', price: 4.5, stock: 12 },
      })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    assert.equal(onCreated.mock.calls.length, 1)
    renderer.unmount()
  })

  it('ProductRow: sets min={0}, rejects invalid numeric edits, preserves draft on failure, and guards double-click', async () => {
    const product = { id: 7, name: 'Mocha', price: 5.0, stock: 8 }
    const deferred = createDeferred<boolean>()
    const onSave = jest.fn<Promise<boolean>, [typeof product]>(
      () => deferred.promise
    )
    const onDelete = jest.fn()

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <ProductRow product={product} onSave={onSave} onDelete={onDelete} />
      )
    })

    const [nameInput, priceInput, stockInput] =
      renderer.root.findAllByType('input')
    assert.equal(priceInput.props.min, 0)
    assert.equal(stockInput.props.min, 0)

    const saveBtn = findButton(renderer.root, /Save/)

    // Invalid blank price and negative stock -> rejected, never saves 0, draft preserved
    act(() => {
      nameInput.props.onChange({ target: { value: 'Dark Mocha' } })
      priceInput.props.onChange({ target: { value: '' } })
      stockInput.props.onChange({ target: { value: '-3' } })
    })
    await act(async () => {
      await saveBtn.props.onClick()
    })
    assert.equal(onSave.mock.calls.length, 0)
    assert.equal(
      renderer.root.findAllByType('input')[0].props.value,
      'Dark Mocha'
    )
    assert.equal(
      renderer.root.findAllByType('input')[1].props['aria-invalid'],
      'true'
    )
    assert.equal(
      renderer.root.findAllByType('input')[2].props['aria-invalid'],
      'true'
    )

    // Valid values + rapid double-click -> single save call, Saving..., draft preserved on failure
    act(() => {
      renderer.root
        .findAllByType('input')[1]
        .props.onChange({ target: { value: '5.25' } })
      renderer.root
        .findAllByType('input')[2]
        .props.onChange({ target: { value: '15' } })
    })

    const readySaveBtn = findButton(renderer.root, /Save/)
    act(() => {
      readySaveBtn.props.onClick()
      readySaveBtn.props.onClick()
    })

    assert.equal(onSave.mock.calls.length, 1)
    assert.deepEqual(onSave.mock.calls[0][0], {
      id: 7,
      name: 'Dark Mocha',
      price: 5.25,
      stock: 15,
    })
    const savingBtn = findButton(renderer.root, /Saving\.\.\./)
    assert.equal(savingBtn.props.disabled, true)
    assert.equal(savingBtn.props['aria-busy'], 'true')

    // Simulate failed save (returns false) -> draft edits remain intact
    await act(async () => {
      deferred.resolve(false)
      await Promise.resolve()
      await Promise.resolve()
    })

    assert.equal(
      renderer.root.findAllByType('input')[0].props.value,
      'Dark Mocha'
    )
    assert.equal(renderer.root.findAllByType('input')[1].props.value, '5.25')
    assert.equal(renderer.root.findAllByType('input')[2].props.value, '15')

    renderer.unmount()
  })

  it('CreateUserForm: guards rapid double-click, shows Creating User..., and parses 422 array errors', async () => {
    const onCreated = jest.fn()
    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(<CreateUserForm onCreated={onCreated} />)
    })

    const [usernameInput, passwordInput] = renderer.root.findAllByType('input')
    const createBtn = findButton(renderer.root, 'Create User')

    act(() => {
      usernameInput.props.onChange({ target: { value: 'barista2' } })
      passwordInput.props.onChange({ target: { value: 'short' } })
    })

    const deferred = createDeferred<unknown>()
    mockApi.post.mockImplementationOnce(() => deferred.promise)

    act(() => {
      createBtn.props.onClick()
      createBtn.props.onClick()
    })

    assert.equal(mockApi.post.mock.calls.length, 1)
    const pendingBtn = findButton(renderer.root, 'Creating User...')
    assert.equal(pendingBtn.props.disabled, true)
    assert.equal(pendingBtn.props['aria-busy'], 'true')

    await act(async () => {
      deferred.reject({
        response: {
          status: 422,
          data: {
            detail: [
              {
                loc: ['body', 'password'],
                msg: 'String should have at least 8 characters',
              },
            ],
          },
        },
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    const alert = renderer.root.find(
      (n) => n.type === 'div' && n.props?.role === 'alert'
    )
    assert.match(
      getText(alert),
      /password: String should have at least 8 characters/
    )

    renderer.unmount()
  })
})
