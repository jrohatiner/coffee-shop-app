import { expect, Page, test } from '@playwright/test'

function createJwt(
  sub: string,
  expOffsetSeconds = 3600,
  is_manager = true,
  user_id = 1
): string {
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

const API_PREFIXES = [
  '/auth',
  '/dashboard',
  '/orders',
  '/inventory',
  '/reports',
  '/users',
]

function getApiPath(url: URL): string | null {
  const { pathname } = url
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    return pathname.slice(4) || '/'
  }
  if (
    API_PREFIXES.some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
    )
  ) {
    return pathname
  }
  return null
}

async function mockBackendApi(page: Page, validJwt: string) {
  await page.route('**/ws/**', async (route) => {
    await route.abort()
  })

  await page.route(
    (url) => getApiPath(url) !== null,
    async (route) => {
      if (route.request().resourceType() === 'document') {
        await route.fallback()
        return
      }
      const apiPath = getApiPath(new URL(route.request().url()))
      if (apiPath === '/auth/token') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            access_token: validJwt,
            token_type: 'bearer',
          }),
        })
        return
      }
      if (apiPath === '/dashboard/summary') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            totalSales: 284.5,
            recentOrders: [
              {
                id: 101,
                status: 'completed',
                created_at: '2026-11-20T15:30:00Z',
              },
            ],
          }),
        })
        return
      }
      if (apiPath === '/orders') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'x-has-more': 'false' },
          body: JSON.stringify([
            {
              id: 101,
              status: 'completed',
              created_at: '2026-11-20T15:30:00Z',
            },
          ]),
        })
        return
      }
      if (apiPath === '/inventory') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            { id: 1, name: 'Espresso', price: 3.5, stock: 25 },
          ]),
        })
        return
      }
      if (apiPath?.startsWith('/reports/')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            { id: 1, report_type: 'daily', total_sales: 284.5 },
          ]),
        })
        return
      }
      if (apiPath === '/users') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            { id: 1, username: 'manager@coffeeshop.example', is_manager: true },
          ]),
        })
        return
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '[]',
      })
    }
  )
}

test.describe('AuthProvider navigation, hydration parity, and session sync', () => {
  test('signs in, navigates all 5 protected routes, reloads without hydration warnings, and handles logout + expired tokens', async ({
    page,
  }) => {
    const validJwt = createJwt('manager@coffeeshop.example', 3600)
    await mockBackendApi(page, validJwt)

    const hydrationWarnings: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error' || msg.type() === 'warning') {
        const text = msg.text()
        if (/hydrat|did not match|server HTML/i.test(text)) {
          hydrationWarnings.push(text)
        }
      }
    })
    page.on('pageerror', (err) => {
      if (/hydrat|did not match|server HTML/i.test(err.message)) {
        hydrationWarnings.push(err.message)
      }
    })

    // Sign in on /login -> Dashboard
    await page.goto('/login')
    await expect(page).toHaveTitle('Login - Coffee Shop POS')
    await page.getByLabel('Username').fill('manager@coffeeshop.example')
    await page.getByLabel('Password').fill('secret123')
    await page.getByRole('button', { name: 'Sign in' }).click()

    await expect(page).toHaveURL(/\/dashboard$/, { timeout: 15000 })
    await expect(page).toHaveTitle('Dashboard - Coffee Shop POS')
    await expect(
      page.getByRole('heading', { name: 'Dashboard', level: 1 })
    ).toBeVisible({
      timeout: 15000,
    })

    // Navigate across all five protected pages via Navbar links
    await page.getByRole('link', { name: 'Orders' }).click()
    await expect(page).toHaveURL(/\/orders$/, { timeout: 15000 })
    await expect(
      page.getByRole('heading', { name: 'Orders', level: 1 })
    ).toBeVisible({
      timeout: 15000,
    })

    await page.getByRole('link', { name: 'Inventory' }).click()
    await expect(page).toHaveURL(/\/inventory$/, { timeout: 15000 })
    await expect(
      page.getByRole('heading', { name: 'Inventory', level: 1 })
    ).toBeVisible({
      timeout: 15000,
    })

    await page.getByRole('link', { name: 'Reports' }).click()
    await expect(page).toHaveURL(/\/reports$/, { timeout: 15000 })
    await expect(
      page.getByRole('heading', { name: 'Sales Reports', level: 1 })
    ).toBeVisible({
      timeout: 15000,
    })

    await page.getByRole('link', { name: 'Users' }).click()
    await expect(page).toHaveURL(/\/users$/, { timeout: 15000 })
    await expect(
      page.getByRole('heading', { name: 'User Management', level: 1 })
    ).toBeVisible({
      timeout: 15000,
    })

    // Hard reload on protected route produces zero hydration warnings
    await page.goto('/orders')
    await expect(
      page.getByRole('heading', { name: 'Orders', level: 1 })
    ).toBeVisible({
      timeout: 15000,
    })
    await page.reload()
    await expect(
      page.getByRole('heading', { name: 'Orders', level: 1 })
    ).toBeVisible({
      timeout: 15000,
    })
    expect(hydrationWarnings).toEqual([])

    // Logout clears token and navigates to /login
    await page.getByRole('button', { name: 'Logout' }).click()
    await expect(page).toHaveURL(/\/login$/)
    expect(
      await page.evaluate(() => window.localStorage.getItem('token'))
    ).toBeNull()

    // Visiting /orders with an expired JWT clears localStorage and redirects to /login once
    const expiredJwt = createJwt('expired@coffeeshop.example', -120)
    await page.evaluate(
      (jwt) => window.localStorage.setItem('token', jwt),
      expiredJwt
    )
    await page.goto('/orders')
    await expect(page).toHaveURL(/\/login$/)
    expect(
      await page.evaluate(() => window.localStorage.getItem('token'))
    ).toBeNull()
    expect(hydrationWarnings).toEqual([])
  })

  test('hides Navbar on logged-out /, routes staff logins to /orders, renders read-only /inventory, and redirects manager URLs to /orders', async ({
    page,
  }) => {
    const staffJwt = createJwt('staff@coffeeshop.example', 3600, false, 2)
    const managerEndpointHits: string[] = []

    await mockBackendApi(page, staffJwt)
    await page.route(
      (url) => {
        const apiPath = getApiPath(url)
        return (
          apiPath === '/dashboard/summary' ||
          Boolean(apiPath?.startsWith('/reports/')) ||
          Boolean(apiPath?.startsWith('/users'))
        )
      },
      async (route) => {
        if (route.request().resourceType() === 'document') {
          await route.fallback()
          return
        }
        const apiPath = getApiPath(new URL(route.request().url()))
        if (apiPath) {
          managerEndpointHits.push(apiPath)
        }
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'Manager only' }),
        })
      }
    )

    const hydrationWarnings: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error' || msg.type() === 'warning') {
        const text = msg.text()
        if (/hydrat|did not match|server HTML/i.test(text)) {
          hydrationWarnings.push(text)
        }
      }
    })
    page.on('pageerror', (err) => {
      if (/hydrat|did not match|server HTML/i.test(err.message)) {
        hydrationWarnings.push(err.message)
      }
    })

    // 1. Logged-out visitor opens / -> hides Navbar and Logout and redirects cleanly to /login
    let sawNavOrLogoutBeforeLogin = false
    page.on('framenavigated', async () => {
      if (page.url().endsWith('/')) {
        const navCount = await page
          .locator('nav')
          .count()
          .catch(() => 0)
        const logoutCount = await page
          .getByRole('button', { name: 'Logout' })
          .count()
          .catch(() => 0)
        if (navCount > 0 || logoutCount > 0) {
          sawNavOrLogoutBeforeLogin = true
        }
      }
    })

    await page.goto('/')
    await expect(page).toHaveURL(/\/login$/, { timeout: 15000 })
    await expect(page).toHaveTitle('Login - Coffee Shop POS')
    await expect(page.locator('nav')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Logout' })).toHaveCount(0)
    expect(sawNavOrLogoutBeforeLogin).toBe(false)

    // 2. Barista signs in as staff -> routes directly to /orders with 2-link Navbar
    await page.getByLabel('Username').fill('staff')
    await page.getByLabel('Password').fill('staff123')
    await page.getByRole('button', { name: 'Sign in' }).click()

    await expect(page).toHaveURL(/\/orders$/, { timeout: 15000 })
    await expect(page).toHaveTitle('Orders - Coffee Shop POS')
    await expect(
      page.getByRole('heading', { name: 'Orders', level: 1 })
    ).toBeVisible()

    const nav = page.getByRole('navigation', { name: 'Primary' })
    await expect(nav).toBeVisible()
    await expect(nav.getByRole('link')).toHaveText(['Orders', 'Inventory'])
    await expect(nav.getByRole('link', { name: 'Dashboard' })).toHaveCount(0)
    await expect(nav.getByRole('link', { name: 'Reports' })).toHaveCount(0)
    await expect(nav.getByRole('link', { name: 'Users' })).toHaveCount(0)

    // 3. /inventory renders read-only stock without CreateProductForm or Save/Delete controls
    await nav.getByRole('link', { name: 'Inventory' }).click()
    await expect(page).toHaveURL(/\/inventory$/, { timeout: 15000 })
    await expect(page).toHaveTitle('Inventory - Coffee Shop POS')
    await expect(
      page.getByRole('heading', { name: 'Inventory', level: 1 })
    ).toBeVisible()
    await expect(page.locator('main')).toContainText('Espresso')
    await expect(page.locator('main')).toContainText('$3.50')
    await expect(page.locator('main')).toContainText('Stock: 25')
    await expect(
      page.getByRole('heading', { name: 'Create New Product' })
    ).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Add Product' })).toHaveCount(
      0
    )
    await expect(page.getByRole('button', { name: /^Save/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^Delete/ })).toHaveCount(0)

    // 4. Direct navigation to manager routes skips manager API calls and redirects to /orders
    for (const managerRoute of ['/dashboard', '/reports', '/users']) {
      await page.goto(managerRoute)
      await expect(page).toHaveURL(/\/orders$/, { timeout: 15000 })
      await expect(
        page.getByRole('button', { name: 'Create User' })
      ).toHaveCount(0)
    }
    expect(managerEndpointHits).toEqual([])
    expect(hydrationWarnings).toEqual([])
  })
})
