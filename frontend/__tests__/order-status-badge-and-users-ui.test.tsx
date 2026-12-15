import assert from 'node:assert/strict'
import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'

const fakeRouter = {
  pathname: '/orders',
  push: jest.fn(() => Promise.resolve(true)),
}

jest.mock('next/router', () => ({
  useRouter: () => fakeRouter,
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string
    children: React.ReactNode
  }) => React.createElement('a', { href, ...rest }, children),
}))

jest.mock('socket.io-client', () => ({
  io: () => ({
    on: () => {},
    disconnect: () => {},
  }),
}))

import api from '../lib/api'
import OrderStatusBadge from '../components/ui/OrderStatusBadge'
import OrderDetailModal from '../components/OrderDetailModal'
import PaginationControls from '../components/ui/PaginationControls'
import Orders from '../pages/orders'
import Dashboard from '../pages/dashboard'
import Users from '../pages/users'
import {
  createMemoryStorage,
  createTestJwt,
  flushPromises,
  getText,
} from './test-helpers'

interface TestGlobal {
  IS_REACT_ACT_ENVIRONMENT?: boolean
  localStorage?: ReturnType<typeof createMemoryStorage>
}

const testGlobal = globalThis as unknown as TestGlobal

describe('OrderStatusBadge', () => {
  it('renders plain-language labels and semantic status token classes for all canonical and fallback statuses', () => {
    const cases: Array<{
      status: string
      expectedLabel: string
      expectedClassFragment: string
    }> = [
      {
        status: 'pending',
        expectedLabel: 'Pending',
        expectedClassFragment: 'bg-status-pending-bg',
      },
      {
        status: 'in_progress',
        expectedLabel: 'In Progress',
        expectedClassFragment: 'bg-status-in-progress-bg',
      },
      {
        status: 'completed',
        expectedLabel: 'Completed',
        expectedClassFragment: 'bg-status-completed-bg',
      },
      {
        status: 'cancelled',
        expectedLabel: 'Cancelled',
        expectedClassFragment: 'bg-status-cancelled-bg',
      },
      {
        status: 'on_hold',
        expectedLabel: 'On Hold',
        expectedClassFragment: 'bg-status-neutral-bg',
      },
    ]

    for (const { status, expectedLabel, expectedClassFragment } of cases) {
      let renderer!: TestRenderer.ReactTestRenderer
      try {
        act(() => {
          renderer = TestRenderer.create(<OrderStatusBadge status={status} />)
        })
        const span = renderer.root.findByType('span')
        assert.equal(getText(span), expectedLabel)
        assert.ok(
          String(span.props.className).includes(expectedClassFragment),
          `Expected "${span.props.className}" to include "${expectedClassFragment}"`
        )
      } finally {
        renderer?.unmount()
      }
    }
  })
})

describe('Staff UI status badges, filter labels, and Users alignment', () => {
  const originalApiGet = api.get

  beforeEach(() => {
    testGlobal.IS_REACT_ACT_ENVIRONMENT = true
    const storage = createMemoryStorage()
    storage.setItem(
      'token',
      createTestJwt({ sub: 'alice', is_manager: true, user_id: 1 })
    )
    testGlobal.localStorage = storage
  })

  afterEach(() => {
    api.get = originalApiGet
  })

  it('renders OrderStatusBadge in Orders rows and plain-language labels with raw enum values in Status Filter', async () => {
    api.get = (async (url: string) => {
      if (url.startsWith('/inventory')) {
        return { data: [] }
      }
      if (url.startsWith('/orders')) {
        return {
          data: [
            {
              id: 301,
              status: 'pending',
              created_at: '2026-12-10T14:14:00Z',
              total_price: 12.5,
            },
            {
              id: 302,
              status: 'in_progress',
              created_at: '2026-12-10T14:08:00Z',
              total_price: 8.75,
            },
            {
              id: 303,
              status: 'completed',
              created_at: '2026-12-10T13:52:00Z',
              total_price: 16.0,
            },
            {
              id: 304,
              status: 'cancelled',
              created_at: '2026-12-10T13:40:00Z',
              total_price: 5.25,
            },
          ],
        }
      }
      return { data: [] }
    }) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Orders />)
        await flushPromises()
      })

      const badges = renderer.root.findAllByType(OrderStatusBadge)
      assert.deepEqual(
        badges.map((b) => getText(b)),
        ['Pending', 'In Progress', 'Completed', 'Cancelled']
      )

      const statusSelect = renderer.root.findByProps({
        id: 'orders-status-filter',
      })
      const options = statusSelect.findAllByType('option').map((opt) => ({
        value: opt.props.value,
        label: getText(opt),
      }))
      assert.deepEqual(options, [
        { value: '', label: 'All statuses' },
        { value: 'pending', label: 'Pending' },
        { value: 'in_progress', label: 'In Progress' },
        { value: 'completed', label: 'Completed' },
        { value: 'cancelled', label: 'Cancelled' },
      ])
    } finally {
      renderer?.unmount()
    }
  })

  it('renders OrderStatusBadge inside OrderDetailModal with contiguous Status label text', async () => {
    api.get = (async () => ({
      data: {
        id: 401,
        status: 'in_progress',
        created_at: '2026-12-10T14:08:00Z',
        total_price: 8.75,
        items: [],
      },
    })) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <OrderDetailModal
            order={{
              id: 401,
              status: 'in_progress',
              created_at: '2026-12-10T14:08:00Z',
              total_price: 8.75,
            }}
            onClose={() => {}}
          />
        )
        await flushPromises()
      })

      const badge = renderer.root.findByType(OrderStatusBadge)
      assert.equal(getText(badge), 'In Progress')
      const modalText = getText(renderer.root)
      assert.ok(modalText.includes('Status: In Progress'))
      assert.ok(!modalText.includes('in_progress'))
    } finally {
      renderer?.unmount()
    }
  })

  it('renders OrderStatusBadge in Dashboard Recent Orders without raw snake_case strings', async () => {
    api.get = (async () => ({
      data: {
        totalSales: 21.25,
        recentOrders: [
          {
            id: 501,
            status: 'in_progress',
            created_at: '2026-12-10T14:08:00Z',
          },
          {
            id: 502,
            status: 'cancelled',
            created_at: '2026-12-10T13:40:00Z',
          },
        ],
      },
    })) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Dashboard />)
        await flushPromises()
      })

      const badges = renderer.root.findAllByType(OrderStatusBadge)
      assert.deepEqual(
        badges.map((b) => getText(b)),
        ['In Progress', 'Cancelled']
      )
      assert.ok(!getText(renderer.root).includes('in_progress'))
    } finally {
      renderer?.unmount()
    }
  })

  it('renders Create New User and Existing Users headings and delegates pagination to PaginationControls on Users page', async () => {
    api.get = (async () => ({
      data: [
        { id: 1, username: 'alice', is_manager: true },
        { id: 2, username: 'bob', is_manager: false },
      ],
    })) as unknown as typeof api.get

    let renderer!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        renderer = TestRenderer.create(<Users />)
        await flushPromises()
      })

      const headings = renderer.root.findAllByType('h2').map(getText)
      assert.deepEqual(headings, ['Create New User', 'Existing Users'])

      const paginationType =
        (
          PaginationControls as unknown as {
            type?: React.ComponentType<unknown>
          }
        ).type ?? PaginationControls
      const pagination = renderer.root.findByType(paginationType)
      assert.equal(pagination.props.singularLabel, 'user')
      assert.equal(pagination.props.pluralLabel, 'users')
      assert.equal(pagination.props.announceStatus, true)
      assert.equal(pagination.props.itemCount, 2)
      assert.ok(pagination.props.prevButtonRef)
      assert.ok(pagination.props.nextButtonRef)
    } finally {
      renderer?.unmount()
    }
  })
})
