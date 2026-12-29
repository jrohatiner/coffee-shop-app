import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import type { Decoded } from '../hooks/useAuth'

;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const mockRouterPush = jest.fn(() => Promise.resolve(true))
jest.mock('next/router', () => ({
  useRouter: () => ({
    pathname: '/dashboard',
    query: {},
    push: mockRouterPush,
  }),
}))

let currentAuthUser: Decoded | null = null
jest.mock('../hooks/useAuth', () => ({
  useAuth: () => currentAuthUser,
}))

import { useManagerGuard } from '../hooks/useManagerGuard'

function GuardHarness({
  redirectTo,
  onResult,
}: {
  redirectTo?: string
  onResult: (user: Decoded | null) => void
}) {
  const guardedUser = useManagerGuard(redirectTo)
  onResult(guardedUser)
  if (!guardedUser) return null
  return <div>{guardedUser.sub}</div>
}

describe('useManagerGuard', () => {
  beforeEach(() => {
    currentAuthUser = null
    mockRouterPush.mockClear()
  })

  test('returns the authenticated manager user without redirecting', () => {
    const managerUser: Decoded = {
      exp: 4102444800,
      sub: 'manager',
      user_id: 1,
      is_manager: true,
    }
    currentAuthUser = managerUser
    let latestResult: Decoded | null = null

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <GuardHarness
          onResult={(u) => {
            latestResult = u
          }}
        />
      )
    })

    expect(latestResult).toEqual(managerUser)
    expect(renderer.toJSON()).toEqual({
      type: 'div',
      props: {},
      children: ['manager'],
    })
    expect(mockRouterPush).not.toHaveBeenCalled()

    renderer.unmount()
  })

  test('returns user when is_manager is undefined without redirecting', () => {
    const legacyManager: Decoded = {
      exp: 4102444800,
      sub: 'legacy-manager',
      user_id: 3,
    }
    currentAuthUser = legacyManager
    let latestResult: Decoded | null = null

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <GuardHarness
          onResult={(u) => {
            latestResult = u
          }}
        />
      )
    })

    expect(latestResult).toEqual(legacyManager)
    expect(renderer.toJSON()).not.toBeNull()
    expect(mockRouterPush).not.toHaveBeenCalled()

    renderer.unmount()
  })

  test('returns null and redirects once to /orders for non-manager users across re-renders', () => {
    currentAuthUser = {
      exp: 4102444800,
      sub: 'staff',
      user_id: 2,
      is_manager: false,
    }
    let latestResult: Decoded | null = {
      exp: 1,
      sub: 'placeholder',
    }

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <GuardHarness
          onResult={(u) => {
            latestResult = u
          }}
        />
      )
    })

    expect(latestResult).toBeNull()
    expect(renderer.toJSON()).toBeNull()
    expect(mockRouterPush).toHaveBeenCalledTimes(1)
    expect(mockRouterPush).toHaveBeenCalledWith('/orders')

    // Re-rendering while still a non-manager should not trigger a duplicate redirect
    act(() => {
      renderer.update(
        <GuardHarness
          onResult={(u) => {
            latestResult = u
          }}
        />
      )
    })

    expect(latestResult).toBeNull()
    expect(mockRouterPush).toHaveBeenCalledTimes(1)

    renderer.unmount()
  })

  test('supports a custom redirectTo destination', () => {
    currentAuthUser = {
      exp: 4102444800,
      sub: 'staff',
      user_id: 2,
      is_manager: false,
    }

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <GuardHarness redirectTo="/inventory" onResult={() => {}} />
      )
    })

    expect(renderer.toJSON()).toBeNull()
    expect(mockRouterPush).toHaveBeenCalledTimes(1)
    expect(mockRouterPush).toHaveBeenCalledWith('/inventory')

    renderer.unmount()
  })

  test('returns null and does not redirect to /orders when unauthenticated', () => {
    currentAuthUser = null
    let latestResult: Decoded | null = {
      exp: 1,
      sub: 'placeholder',
    }

    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <GuardHarness
          onResult={(u) => {
            latestResult = u
          }}
        />
      )
    })

    expect(latestResult).toBeNull()
    expect(renderer.toJSON()).toBeNull()
    expect(mockRouterPush).not.toHaveBeenCalled()

    renderer.unmount()
  })

  test('resets redirect guard across role transitions (non-manager -> manager -> non-manager and non-manager -> null -> non-manager)', () => {
    const staffUser: Decoded = {
      exp: 4102444800,
      sub: 'staff',
      user_id: 2,
      is_manager: false,
    }
    const managerUser: Decoded = {
      exp: 4102444800,
      sub: 'manager',
      user_id: 1,
      is_manager: true,
    }

    let latestResult: Decoded | null = null
    const capture = (u: Decoded | null) => {
      latestResult = u
    }

    // 1. Start as non-manager -> redirects once
    currentAuthUser = staffUser
    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(<GuardHarness onResult={capture} />)
    })
    expect(latestResult).toBeNull()
    expect(mockRouterPush).toHaveBeenCalledTimes(1)

    // 2. Transition to manager -> returns manager, resets hasRedirectedRef
    currentAuthUser = managerUser
    act(() => {
      renderer.update(<GuardHarness onResult={capture} />)
    })
    expect(latestResult).toEqual(managerUser)
    expect(mockRouterPush).toHaveBeenCalledTimes(1)

    // 3. Transition back to non-manager -> redirects again once
    currentAuthUser = staffUser
    act(() => {
      renderer.update(<GuardHarness onResult={capture} />)
    })
    expect(latestResult).toBeNull()
    expect(mockRouterPush).toHaveBeenCalledTimes(2)

    // 4. Transition to unauthenticated (null) -> resets hasRedirectedRef
    currentAuthUser = null
    act(() => {
      renderer.update(<GuardHarness onResult={capture} />)
    })
    expect(latestResult).toBeNull()
    expect(mockRouterPush).toHaveBeenCalledTimes(2)

    // 5. Transition back to non-manager -> redirects again once
    currentAuthUser = staffUser
    act(() => {
      renderer.update(<GuardHarness onResult={capture} />)
    })
    expect(latestResult).toBeNull()
    expect(mockRouterPush).toHaveBeenCalledTimes(3)

    renderer.unmount()
  })
})
