import type { ReactTestInstance } from 'react-test-renderer'

export interface MemoryStorage {
  getItem: (key: string) => string | null
  setItem: (key: string, val: string) => void
  removeItem: (key: string) => void
  clear: () => void
}

export function createMemoryStorage(): MemoryStorage {
  const store = new Map<string, string>()
  return {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, val: string) => {
      store.set(key, String(val))
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
    clear: () => {
      store.clear()
    },
  }
}

export interface TestJwtOptions {
  sub?: string
  expOffsetSeconds?: number
  is_manager?: boolean
  user_id?: number
}

export function createTestJwt(options: TestJwtOptions = {}): string {
  const {
    sub = 'manager@coffee.test',
    expOffsetSeconds = 3600,
    is_manager = true,
    user_id = 1,
  } = options
  const header = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' })
  ).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      sub,
      user_id,
      is_manager,
      exp: Math.floor(Date.now() / 1000) + expOffsetSeconds,
    })
  ).toString('base64url')
  return `${header}.${payload}.sig`
}

export async function flushPromises(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve()
  }
}

export function getText(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === 'string' ? child : getText(child)))
    .join('')
}

export interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined
  const withGetter = headers as { get?: (key: string) => unknown }
  if (typeof withGetter.get === 'function') {
    const val = withGetter.get(name)
    if (typeof val === 'string') return val
  }
  const record = headers as Record<string, unknown>
  const direct = record[name] ?? record[name.toLowerCase()]
  return typeof direct === 'string' ? direct : undefined
}
