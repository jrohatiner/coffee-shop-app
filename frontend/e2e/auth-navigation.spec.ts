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
  const pathname = url.pathname.replace(/\/+$/, '') || '/'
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
      if (apiPath === '/orders/') {
      if (apiPath === '/orders' || apiPath === '/orders/') {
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
      if (apiPath === '/inventory/') {
      if (apiPath === '/inventory' || apiPath === '/inventory/') {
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
        const reportType = apiPath.split('/').pop() || 'daily'
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'x-has-more': 'false' },
          body: JSON.stringify([
            {
              id: 1,
              report_type: 'daily',
              report_type: reportType,
              total_sales: 284.5,
              created_at: '2026-11-20T00:00:00Z',
            },
          ]),
        })
        return
      }
      if (apiPath === '/users/') {
      if (apiPath === '/users' || apiPath === '/users/') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            { id: 1, username: 'manager@coffeeshop.example', is_manager: true },
          ]),
        })
        return
      }
      if (
        apiPath === '/orders' ||
        apiPath === '/inventory' ||
        apiPath === '/users'
      ) {
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({
            detail: `Unexpected non-canonical bare collection path: ${apiPath}`,
          }),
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
    await expect(page.locator('main')).toContainText('$284.50')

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
    await expect(page.locator('main')).toContainText('DAILY')
    await expect(page.locator('main')).toContainText('2026')
    await expect(page.locator('main')).toContainText('$284.50')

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

  test('issues canonical trailing-slash GET and POST requests on /inventory/, /orders/, and /users/ with single payload uploads', async ({
    page,
  }) => {
    const managerJwt = createJwt('manager@coffeeshop.example', 3600, true, 1)
    await page.addInitScript((jwt) => {
      window.localStorage.setItem('token', jwt)
    }, managerJwt)

    await page.route('**/ws/**', (route) => route.abort())

    const recordedCalls: Array<{ method: string; pathname: string }> = []
    let products = [{ id: 1, name: 'Espresso', price: 3.5, stock: 25 }]
    let orders = [
      {
        id: 101,
        status: 'pending',
        created_at: '2026-11-20T15:30:00Z',
        items: [{ id: 1, quantity: 1, product: { name: 'Espresso' } }],
      },
    ]
    let users = [{ id: 1, username: 'manager', is_manager: true }]

    await page.route(
      (url) =>
        [
          '/inventory',
          '/inventory/',
          '/orders',
          '/orders/',
          '/users',
          '/users/',
        ].includes(url.pathname.replace(/^\/api(?=\/)/, '')),
      async (route) => {
        const req = route.request()
        if (req.resourceType() === 'document') {
          await route.continue()
          return
        }
        const url = new URL(req.url())
        const apiPath = url.pathname.replace(/^\/api(?=\/)/, '')
        recordedCalls.push({ method: req.method(), pathname: apiPath })

        if (apiPath === '/inventory/' && req.method() === 'GET') {
      (url) => getApiPath(url) !== null,
      async (route) => {
        if (route.request().resourceType() === 'document') {
          await route.fallback()
          return
        }
        const req = route.request()
        const pathname = getApiPath(new URL(req.url())) ?? ''
        recordedCalls.push({ method: req.method(), pathname })

        if (pathname === '/inventory/' && req.method() === 'GET') {
        const req = route.request()
        if (req.resourceType() === 'document') {
          await route.fallback()
          return
        }
        const url = new URL(req.url())
        const apiPath = getApiPath(url) || url.pathname
        recordedCalls.push({ method: req.method(), pathname: apiPath })

        if (apiPath === '/inventory/' && req.method() === 'GET') {
        const apiPathname = url.pathname.startsWith('/api/')
          ? url.pathname.slice(4)
          : url.pathname
        recordedCalls.push({ method: req.method(), pathname: apiPathname })

        if (apiPathname === '/inventory/' && req.method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(products),
          })
          return
        }
        if (apiPath === '/inventory/' && req.method() === 'POST') {
        if (pathname === '/inventory/' && req.method() === 'POST') {
        if (apiPathname === '/inventory/' && req.method() === 'POST') {
          const body = req.postDataJSON()
          const created = {
            id: 2,
            name: body.name,
            price: body.price,
            stock: body.stock,
          }
          products = [...products, created]
          await route.fulfill({
            status: 201,
            contentType: 'application/json',
            body: JSON.stringify(created),
          })
          return
        }
        if (apiPath === '/orders/' && req.method() === 'GET') {
        if (pathname === '/orders/' && req.method() === 'GET') {
        if (apiPathname === '/orders/' && req.method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'x-has-more': 'false' },
            body: JSON.stringify(orders),
          })
          return
        }
        if (apiPath === '/orders/' && req.method() === 'POST') {
        if (pathname === '/orders/' && req.method() === 'POST') {
        if (apiPathname === '/orders/' && req.method() === 'POST') {
          const body = req.postDataJSON()
          const created = {
            id: 102,
            status: body.status,
            created_at: '2026-11-20T16:00:00Z',
            items: [{ id: 2, quantity: 1, product: { name: 'Flat White' } }],
          }
          orders = [created, ...orders]
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(created),
          })
          return
        }
        if (apiPath === '/users/' && req.method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(users),
          })
          return
        }
        if (apiPath === '/users/' && req.method() === 'POST') {
          const body = req.postDataJSON()
          const created = {
            id: 2,
            username: body.username,
            is_manager: Boolean(body.is_manager),
          }
          users = [...users, created]
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(created),
          })
          return
        }
        }
        if (apiPath === '/users/' && req.method() === 'GET') {
        if (pathname === '/users/' && req.method() === 'GET') {
        if (apiPathname === '/users/' && req.method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(users),
          })
          return
        }
        if (apiPath === '/users/' && req.method() === 'POST') {
        if (pathname === '/users/' && req.method() === 'POST') {
        if (apiPathname === '/users/' && req.method() === 'POST') {
          const body = req.postDataJSON()
          const created = {
            id: 2,
            username: body.username,
            is_manager: Boolean(body.is_manager),
          }
          users = [...users, created]
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(created),
          })
          return
        }

        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({
            detail: `Unexpected request ${req.method()} ${url.pathname}`,
            detail: `Unexpected request ${req.method()} ${apiPath}`,
            detail: `Unexpected request ${req.method()} ${pathname}`,
            detail: `Unexpected request ${req.method()} ${apiPathname}`,
          }),
        })
      }
    )

    // 1. Inventory GET + POST /inventory/
    await page.goto('/inventory')
    await page.getByPlaceholder('e.g. Flat White').fill('Flat White')
    await page.getByPlaceholder('e.g. 4.50').fill('4.75')
    await page.getByPlaceholder('e.g. 50').fill('20')
    await page.getByRole('button', { name: 'Add Product' }).click()
    await expect(
      page.locator('fieldset', { hasText: 'Flat White' })
    ).toBeVisible()

    // 2. Orders GET /orders/ + GET /inventory/ + POST /orders/
    await page.goto('/orders')
    await page.getByRole('spinbutton').first().fill('1')
    await page.getByRole('button', { name: 'Create Order' }).click()
    await expect(page.locator('tbody tr', { hasText: '102' })).toBeVisible()

    // 3. Users GET + POST /users/
    await page.goto('/users')
    await page.getByLabel('Username').fill('barista_new')
    await page.getByLabel('Password').fill('password123')
    await page.getByRole('button', { name: 'Create User' }).click()
    await expect(page.locator('main')).toContainText('barista_new')

    // Zero bare collection requests occurred; each POST uploaded once to canonical trailing-slash URL
    const bareHits = recordedCalls.filter((c) =>
      ['/orders', '/inventory', '/users'].includes(c.pathname)
    )
    expect(bareHits).toEqual([])
    expect(
      recordedCalls.filter(
        (c) => c.method === 'POST' && c.pathname === '/inventory/'
      )
    ).toHaveLength(1)
    expect(
      recordedCalls.filter(
        (c) => c.method === 'POST' && c.pathname === '/orders/'
      )
    ).toHaveLength(1)
    expect(
      recordedCalls.filter(
        (c) => c.method === 'POST' && c.pathname === '/users/'
      )
    ).toHaveLength(1)
  })
})
