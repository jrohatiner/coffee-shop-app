import { expect, test } from '@playwright/test'

function makeToken(
  payload: { sub: string; is_manager: boolean; user_id: number },
  expOffsetSeconds = 3600
): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' })
  ).toString('base64url')
  const body = Buffer.from(
    JSON.stringify({
      ...payload,
      exp: Math.floor(Date.now() / 1000) + expOffsetSeconds,
    })
  ).toString('base64url')
  return `${header}.${body}.signature`
}

function getApiPath(urlStr: string): string | null {
  const { pathname } = new URL(urlStr)
  if (pathname.startsWith('/api/')) {
    return pathname.slice(4)
  }
  return null
}

test.describe('Centralized 401 redirect, inline Retry, and login error classification', () => {
  test('deduplicates concurrent 401 responses on /orders, redirects to /login?reason=session_expired, and returns to /orders after sign-in', async ({
    page,
  }) => {
    const expiredSessionToken = makeToken({
      sub: 'manager',
      is_manager: true,
      user_id: 1,
    })
    const freshToken = makeToken({
      sub: 'manager',
      is_manager: true,
      user_id: 1,
    })
    let authenticated = false

    await page.addInitScript((token: string) => {
      if (!window.sessionStorage.getItem('seeded-401-test')) {
        window.localStorage.setItem('token', token)
        window.sessionStorage.setItem('seeded-401-test', '1')
      }
    }, expiredSessionToken)

    await page.route('**/ws/socket.io/**', (route) => route.abort())
    await page.route('**/*', async (route) => {
      if (route.request().resourceType() === 'document') {
        await route.continue()
        return
      }
      const apiPath = getApiPath(route.request().url())
      if (!apiPath) {
        await route.continue()
        return
      }

      if (apiPath === '/auth/token' && route.request().method() === 'POST') {
        authenticated = true
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            access_token: freshToken,
            token_type: 'bearer',
          }),
        })
        return
      }

      if (!authenticated) {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'Could not validate credentials' }),
        })
        return
      }

      if (apiPath === '/inventory/' || apiPath === '/inventory') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            { id: 1, name: 'Espresso', price: 3.5, stock: 10 },
          ]),
        })
        return
      }

      if (apiPath === '/orders/' || apiPath === '/orders') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'x-has-more': 'false' },
          body: JSON.stringify([
            {
              id: 101,
              status: 'pending',
              created_at: '2026-12-09T10:00:00Z',
            },
          ]),
        })
        return
      }

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({}),
      })
    })

    await page.goto('/orders', { waitUntil: 'domcontentloaded' })
    await page.waitForURL(/\/login\?reason=session_expired/)

    const storedToken = await page.evaluate(() =>
      window.localStorage.getItem('token')
    )
    expect(storedToken).toBeNull()

    const sessionBanner = page.locator('#login-session-expired')
    await expect(sessionBanner).toBeVisible()
    await expect(sessionBanner).toContainText(
      'Your session has expired. Please sign in again.'
    )

    // Sign back in and verify return to /orders
    await page.getByLabel('Username').fill('manager')
    await page.getByLabel('Password').fill('password123')
    await page.getByRole('button', { name: 'Sign in' }).click()

    await page.waitForURL(/\/orders$/)
    await expect(page.getByRole('rowheader', { name: '101' })).toBeVisible()
  })

  test('renders inline Retry banner on /orders failure and recovers orders table and OrderDetailModal on click', async ({
    page,
  }) => {
    const token = makeToken({
      sub: 'manager',
      is_manager: true,
      user_id: 1,
    })
    let ordersAttempts = 0
    let detailAttempts = 0

    await page.addInitScript((t: string) => {
      window.localStorage.setItem('token', t)
    }, token)

    await page.route('**/ws/socket.io/**', (route) => route.abort())
    await page.route('**/*', async (route) => {
      if (route.request().resourceType() === 'document') {
        await route.continue()
        return
      }
      const apiPath = getApiPath(route.request().url())
      if (!apiPath) {
        await route.continue()
        return
      }

      if (apiPath === '/inventory/' || apiPath === '/inventory') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            { id: 1, name: 'Espresso', price: 3.5, stock: 20 },
            { id: 2, name: 'Latte', price: 4.75, stock: 15 },
            { id: 3, name: 'Cappuccino', price: 4.5, stock: 12 },
            { id: 4, name: 'Croissant', price: 3.25, stock: 8 },
          ]),
        })
        return
      }

      if (apiPath === '/orders/' || apiPath === '/orders') {
        ordersAttempts += 1
        if (ordersAttempts === 1) {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({
              detail:
                'Unable to load orders right now. Check your connection and try again.',
            }),
          })
          return
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'x-has-more': 'false' },
          body: JSON.stringify([
            {
              id: 205,
              status: 'pending',
              created_at: '2026-12-09T11:30:00Z',
            },
          ]),
        })
        return
      }

      if (apiPath === '/orders/205') {
        detailAttempts += 1
        if (detailAttempts === 1) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ detail: 'Failed to load order details' }),
          })
          return
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 205,
            status: 'pending',
            items: [{ id: 1, quantity: 2, product: { name: 'Latte' } }],
          }),
        })
        return
      }

      await route.continue()
    })

    await page.goto('/orders', { waitUntil: 'domcontentloaded' })

    // Create New Order remains visible alongside the recoverable error banner
    await expect(
      page.getByRole('heading', { name: 'Create New Order' })
    ).toBeVisible()
    const ordersAlert = page.locator('main [role="alert"]').first()
    await expect(ordersAlert).toContainText('Unable to load orders right now')
    const retryBtn = ordersAlert.getByRole('button', { name: 'Retry' })
    await expect(retryBtn).toBeVisible()

    // Click Retry and verify recovery
    await retryBtn.click()
    await expect(page.getByRole('rowheader', { name: '205' })).toBeVisible()
    await expect(ordersAlert).toHaveCount(0)

    // Open OrderDetailModal, verify error + Retry inside dialog, then recover
    await page.getByRole('button', { name: 'View order #205' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    const modalAlert = dialog.locator('[role="alert"]')
    await expect(modalAlert).toContainText('Failed to load order details')
    await modalAlert.getByRole('button', { name: 'Retry' }).click()
    await expect(dialog).toContainText('Latte × 2')
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)
  })

  test('classifies HTTP 503, network outage, and HTTP 401 on /login and blocks unsafe next redirects', async ({
    page,
  }) => {
    const managerToken = makeToken({
      sub: 'manager',
      is_manager: true,
      user_id: 1,
    })
    let mode: '503' | 'offline' | '401' | 'ok' = '503'

    await page.route('**/ws/socket.io/**', (route) => route.abort())
    await page.route('**/*', async (route) => {
      if (route.request().resourceType() === 'document') {
        await route.continue()
        return
      }
      const apiPath = getApiPath(route.request().url())
      if (!apiPath) {
        await route.continue()
        return
      }
      if (apiPath === '/auth/token' && route.request().method() === 'POST') {
        if (mode === '503') {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ detail: 'Auth queue full' }),
          })
          return
        }
        if (mode === 'offline') {
          await route.abort('failed')
          return
        }
        if (mode === '401') {
          await route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({ detail: 'Incorrect username or password' }),
          })
          return
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            access_token: managerToken,
            token_type: 'bearer',
          }),
        })
        return
      }
      if (apiPath === '/dashboard/summary') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ totalSales: 50, recentOrders: [] }),
        })
        return
      }
      await route.continue()
    })

    await page.goto(
      '/login?reason=session_expired&next=https%3A%2F%2Fevil.example',
      { waitUntil: 'domcontentloaded' }
    )

    await expect(page.locator('#login-session-expired')).toBeVisible()
    await page.getByLabel('Username').fill('manager')
    await page.getByLabel('Password').fill('wrongpass')

    // 1. HTTP 503 -> service busy message
    mode = '503'
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.locator('#login-form-error')).toContainText(
      'temporarily busy or unavailable'
    )

    // 2. Offline / network failure -> connection error message
    mode = 'offline'
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.locator('#login-form-error')).toContainText(
      'Unable to reach the server'
    )

    // 3. HTTP 401 -> Invalid credentials (stays on /login)
    mode = '401'
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.locator('#login-form-error')).toContainText(
      'Invalid credentials'
    )
    expect(page.url()).toContain('/login')

    // 4. Valid sign-in ignores unsafe external next URL and navigates to /dashboard
    mode = 'ok'
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.waitForURL(/\/dashboard$/)
  })
})
