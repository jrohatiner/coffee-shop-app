import { expect, test } from '@playwright/test'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': '*',
}

function createManagerJwt(): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' })
  ).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'manager@coffeeshop.example',
      user_id: 1,
      is_manager: true,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  ).toString('base64url')
  return `${header}.${payload}.sig`
}

function getApiPath(url: URL): string | null {
  if (url.pathname.startsWith('/api/')) {
    return url.pathname.slice(4).replace(/\/+$/, '') || '/'
  }
  if (
    url.origin === 'http://localhost:8000' &&
    !url.pathname.startsWith('/ws/')
  ) {
    return url.pathname.replace(/\/+$/, '') || '/'
  }
  return null
}

test.describe('Dashboard order totals, inline modal, empty state, and live sync', () => {
  test('displays formatted totals, opens OrderDetailModal, updates status, handles Refresh errors, and navigates via View all orders', async ({
    page,
  }) => {
    await page.addInitScript((jwt) => {
      window.localStorage.setItem('token', jwt)
    }, createManagerJwt())

    let orderStatus = 'pending'
    let failNextSummary = false
    let summaryRequestCount = 0

    await page.routeWebSocket(/\/ws\/socket\.io\//, (wsRoute) => {
      wsRoute.onMessage((message) => {
        const text =
          typeof message === 'string' ? message : message.toString('utf8')
        if (text.startsWith('40')) {
          wsRoute.send('40{"sid":"sio-dash-1"}')
        } else if (text === '2') {
          wsRoute.send('3')
        }
      })
      wsRoute.send(
        '0{"sid":"eio-dash-1","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}'
      )
    })

    await page.route(
      (url) => getApiPath(url) !== null,
      async (route) => {
        if (route.request().resourceType() === 'document') {
          await route.fallback()
          return
        }
        if (route.request().method() === 'OPTIONS') {
          await route.fulfill({ status: 204, headers: CORS_HEADERS })
          return
        }
        const apiPath = getApiPath(new URL(route.request().url()))
        if (apiPath === '/dashboard/summary') {
          summaryRequestCount += 1
          if (failNextSummary) {
            failNextSummary = false
            await route.fulfill({
              status: 503,
              headers: CORS_HEADERS,
              contentType: 'application/json',
              body: JSON.stringify({ detail: 'Temporary outage' }),
            })
            return
          }
          await route.fulfill({
            status: 200,
            headers: CORS_HEADERS,
            contentType: 'application/json',
            body: JSON.stringify({
              totalSales: 1428.5,
              recentOrders: [
                {
                  id: 1048,
                  status: orderStatus,
                  created_at: '2026-12-10T14:14:00Z',
                  total_price: 14.75,
                },
                {
                  id: 1047,
                  status: 'completed',
                  created_at: '2026-12-10T14:09:00Z',
                  total_price: 12.5,
                },
              ],
            }),
          })
          return
        }
        if (apiPath === '/orders/1048' && route.request().method() === 'GET') {
          await route.fulfill({
            status: 200,
            headers: CORS_HEADERS,
            contentType: 'application/json',
            body: JSON.stringify({
              id: 1048,
              status: orderStatus,
              created_at: '2026-12-10T14:14:00Z',
              total_price: 14.75,
              items: [
                {
                  id: 1,
                  product_id: 10,
                  quantity: 2,
                  subtotal: 11.0,
                  product: {
                    id: 10,
                    name: 'Oat Milk Latte',
                    price: 5.5,
                    stock: 20,
                  },
                },
                {
                  id: 2,
                  product_id: 11,
                  quantity: 1,
                  subtotal: 3.75,
                  product: {
                    id: 11,
                    name: 'Butter Croissant',
                    price: 3.75,
                    stock: 15,
                  },
                },
              ],
            }),
          })
          return
        }
        if (apiPath === '/orders/1048' && route.request().method() === 'PUT') {
          orderStatus = 'in_progress'
          await route.fulfill({
            status: 200,
            headers: CORS_HEADERS,
            contentType: 'application/json',
            body: JSON.stringify({
              id: 1048,
              status: orderStatus,
              created_at: '2026-12-10T14:14:00Z',
              total_price: 14.75,
              items: [],
            }),
          })
          return
        }
        await route.fulfill({
          status: 200,
          headers: CORS_HEADERS,
          contentType: 'application/json',
          body: '[]',
        })
      }
    )

    await page.goto('/dashboard')
    await expect(
      page.getByRole('heading', { name: 'Dashboard', level: 1 })
    ).toBeVisible()
    await expect(page.getByText('$1428.50')).toBeVisible()
    await expect(page.getByText('$14.75')).toBeVisible()
    await expect(page.getByText('$12.50')).toBeVisible()

    // Click View -> opens OrderDetailModal
    await page.getByRole('button', { name: 'View order #1048' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await expect(
      dialog.getByRole('heading', { name: 'Order #1048' })
    ).toBeVisible()
    await expect(dialog.getByText(/Oat Milk Latte/)).toBeVisible()
    await expect(dialog.getByText(/Butter Croissant/)).toBeVisible()

    // Transition status from modal -> reconciles in place with zero summary refetches
    await dialog.getByRole('button', { name: /Start/ }).click()
    await expect(dialog.getByText('Status: In Progress')).toBeVisible()
    expect(summaryRequestCount).toBe(1)
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toBeHidden()

    // Refresh preserves visible data on transient error
    failNextSummary = true
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(
      page.getByRole('alert').filter({ hasText: 'Temporary outage' })
    ).toBeVisible()
    expect(summaryRequestCount).toBe(2)
    await expect(page.getByRole('rowheader', { name: '#1048' })).toBeVisible()

    // Clicking View all orders navigates to /orders
    await page.getByRole('link', { name: 'View all orders' }).click()
    await expect(page).toHaveURL(/\/orders$/)
  })

  test('renders polite empty state with link to /orders when recentOrders is empty', async ({
    page,
  }) => {
    await page.addInitScript((jwt) => {
      window.localStorage.setItem('token', jwt)
    }, createManagerJwt())

    await page.route(
      (url) => getApiPath(url) === '/dashboard/summary',
      async (route) => {
        await route.fulfill({
          status: 200,
          headers: CORS_HEADERS,
          contentType: 'application/json',
          body: JSON.stringify({ totalSales: 0, recentOrders: [] }),
        })
      }
    )

    await page.goto('/dashboard')
    const emptyStatus = page
      .locator('[role="status"][aria-live="polite"]')
      .filter({ hasText: 'No recent orders yet.' })
    await expect(emptyStatus).toBeVisible()
    await expect(emptyStatus.locator('a[href="/orders"]')).toBeVisible()
  })
})
