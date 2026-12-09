import { expect, Page, test, WebSocketRoute } from '@playwright/test'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': '*',
  'Access-Control-Expose-Headers': 'x-has-more',
}

function createJwt(
  sub = 'manager@coffeeshop.example',
  expOffsetSeconds = 3600,
  isManager = true,
  userId = 1
): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' })
  ).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      sub,
      user_id: userId,
      is_manager: isManager,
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

async function mockRestApi(page: Page, validJwt: string) {
  await page.route(
    (url) => !url.pathname.startsWith('/ws/') && getApiPath(url) !== null,
    (url) => {
      const p = url.pathname.replace(/^\/api/, '')
      return [
        '/auth',
        '/dashboard',
        '/orders',
        '/inventory',
        '/reports',
        '/users',
      ].some((prefix) => p === prefix || p.startsWith(`${prefix}/`))
    },
    (url) => getApiPath(url) !== null,
    async (route) => {
      if (route.request().resourceType() === 'document') {
        await route.fallback()
        return
      }
      const url = new URL(route.request().url())
      const apiPath = url.pathname.replace(/^\/api/, '')
      const apiPath = getApiPath(new URL(route.request().url()))
      if (route.request().method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers: CORS_HEADERS })
        return
      }
      if (apiPath === '/auth/token') {
        await route.fulfill({
          status: 200,
          headers: CORS_HEADERS,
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
          headers: CORS_HEADERS,
          contentType: 'application/json',
          body: JSON.stringify({
            totalSales: 312.75,
            recentOrders: [
              {
                id: 101,
                status: 'pending',
                created_at: '2026-12-07T15:30:00Z',
              },
            ],
          }),
        })
        return
      }
      if (apiPath === '/orders' || apiPath === '/orders/') {
      if (apiPath === '/orders') {
        await route.fulfill({
          status: 200,
          headers: { ...CORS_HEADERS, 'x-has-more': 'false' },
          contentType: 'application/json',
          body: JSON.stringify([
            {
              id: 101,
              status: 'pending',
              created_at: '2026-12-07T15:30:00Z',
            },
            { id: 101, status: 'pending', created_at: '2026-12-07T15:30:00Z' },
          ]),
        })
        return
      }
      if (apiPath === '/inventory' || apiPath === '/inventory/') {
      if (apiPath === '/inventory') {
        await route.fulfill({
          status: 200,
          headers: CORS_HEADERS,
          contentType: 'application/json',
          body: JSON.stringify([
            { id: 1, name: 'Espresso', price: 3.5, stock: 25 },
          ]),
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
}

test.describe('Route-gated dynamic Socket.IO loading, shared realtime session, auth teardown, and polling fallback', () => {
  test('opens 0 connections on /dashboard, shares 1 WebSocket session across /orders <-> /inventory, disconnects on /dashboard, and tears down cleanly on Logout and localStorage clear', async ({
    page,
  }) => {
    const validJwt = createJwt('manager@coffeeshop.example', 3600, true, 1)
    await page.addInitScript((jwt) => {
      window.localStorage.setItem('token', jwt)
    }, validJwt)

    const pollingRequests: string[] = []
    const wsConnections: Array<{
      url: string
      route: WebSocketRoute
      closed: boolean
      clientFrames: string[]
    }> = []
    const capturedSocketHeaders: Array<{
      path: string
      socketId: string | null
    }> = []

    await page.route('**/ws/socket.io/**', async (route) => {
      pollingRequests.push(route.request().url())
      await route.abort()
    })

    await page.routeWebSocket(
      (url) => url.pathname.startsWith('/ws/socket.io/'),
      (wsRoute) => {
        const idx = wsConnections.length + 1
        const entry = {
          url: wsRoute.url(),
          route: wsRoute,
          closed: false,
          clientFrames: [] as string[],
    await page.routeWebSocket('**/ws/socket.io/**', (wsRoute) => {
    await page.routeWebSocket(/\/ws\/socket\.io\//, (wsRoute) => {
      const idx = wsConnections.length + 1
      const entry = {
        url: wsRoute.url(),
        route: wsRoute,
        closed: false,
        clientFrames: [] as string[],
      }
      wsConnections.push(entry)

      wsRoute.onMessage((message) => {
        const text =
          typeof message === 'string' ? message : message.toString('utf8')
        entry.clientFrames.push(text)
        if (text.startsWith('40')) {
          wsRoute.send(`40{"sid":"sio-live-${idx}"}`)
        } else if (text === '2') {
          wsRoute.send('3')
        }
      })

      wsRoute.onClose(() => {
        entry.closed = true
      })

      wsRoute.send(
        JSON.stringify({
          sid: `eio-live-${idx}`,
          upgrades: [],
          pingInterval: 25000,
          pingTimeout: 20000,
          maxPayload: 1000000,
        }).replace(/^/, '0')
      )
    })

    const nav = page.getByRole('navigation', { name: 'Primary' })

    // Step 1: /orders — dynamically loads Socket.IO and opens session #1
    await nav.getByRole('link', { name: 'Orders' }).click()
    await expect(page).toHaveURL(/\/orders$/)
    await expect(
      page.getByRole('heading', { name: 'Orders', level: 1 })
    ).toBeVisible()
    await expect
      .poll(() =>
        wsConnections[0]?.clientFrames.some((f) => f.startsWith('40'))
      )
      .toBe(true)
    expect(wsConnections).toHaveLength(1)
    expect(wsConnections[0].url).toContain('/ws/socket.io/')
    expect(wsConnections[0].url).toContain('transport=websocket')
    expect(pollingRequests).toEqual([])

    // Step 2: /inventory — reuses session #1 with 0 disconnects
    await nav.getByRole('link', { name: 'Inventory' }).click()
    await expect(page).toHaveURL(/\/inventory$/)
    await expect(
      page.getByRole('heading', { name: 'Inventory', level: 1 })
    ).toBeVisible()
    expect(wsConnections).toHaveLength(1)
    expect(wsConnections[0].closed).toBe(false)

    // Step 3: /orders — still reuses session #1
    await nav.getByRole('link', { name: 'Orders' }).click()
    await expect(page).toHaveURL(/\/orders$/)
    await expect(
      page.getByRole('heading', { name: 'Orders', level: 1 })
    ).toBeVisible()
    expect(wsConnections).toHaveLength(1)
    expect(wsConnections[0].closed).toBe(false)

    // Step 4: /dashboard — disconnects session #1 cleanly
    capturedSocketHeaders.length = 0
    await nav.getByRole('link', { name: 'Dashboard' }).click()
    await expect(page).toHaveURL(/\/dashboard$/)
    await expect(
      page.getByRole('heading', { name: 'Dashboard', level: 1 })
    ).toBeVisible()
    await expect.poll(() => wsConnections[0].closed).toBe(true)
    expect(wsConnections).toHaveLength(1)

    // Step 5: /orders — opens fresh session #2, verifies remote events fire 1 toast each
    await nav.getByRole('link', { name: 'Orders' }).click()
    await expect(page).toHaveURL(/\/orders$/)
    await expect(
      page.getByRole('heading', { name: 'Orders', level: 1 })
    ).toBeVisible()
    await expect(page.getByRole('rowheader', { name: '101' })).toBeVisible()

    const politeRegion = page.getByTestId('toast-live-polite')
    wsConnections[1].route.send(
      '42["new_order",{"id":205,"status":"pending","created_at":"2026-12-07T16:00:00Z"}]'
    )
    await expect(
      politeRegion.locator('[data-toast-variant="default"]', {
        hasText: 'New Order',
      })
    ).toHaveCount(1)
    await expect(page.getByRole('rowheader', { name: '205' })).toBeVisible()

    wsConnections[1].route.send(
      '42["order_cancelled",{"id":101,"order_id":101,"status":"cancelled","created_at":"2026-12-07T15:30:00Z"}]'
    )
    await expect(
      politeRegion.locator('[data-toast-variant="default"]', {
        hasText: 'Order cancelled',
      })
    ).toHaveCount(1)

    // Step 6: /inventory — reuses session #2, verifies stock_update fires 1 toast and updates stock
    await nav.getByRole('link', { name: 'Inventory' }).click()
    await expect(page).toHaveURL(/\/inventory$/)
    await expect(
      page.getByRole('heading', { name: 'Inventory', level: 1 })
    ).toBeVisible()
    const espressoStockInput = page.getByRole('spinbutton', {
      name: 'Espresso Stock',
    })
    await expect(espressoStockInput).toHaveValue('25')

    wsConnections[1].route.send(
      '42["stock_update",{"updated":[{"id":1,"name":"Espresso","price":3.5,"stock":17}],"deleted_ids":[]}]'
    )
    await expect(
      politeRegion.locator('[data-toast-variant="default"]', {
        hasText: 'Inventory Changed',
      })
    ).toHaveCount(1)
    await expect(espressoStockInput).toHaveValue('17')

    expect(wsConnections).toHaveLength(2)
    expect(wsConnections[1].closed).toBe(false)
    expect(pollingRequests).toEqual([])

    // Clicking Logout disconnects immediately and opens 0 connections on /login
    await page.getByRole('button', { name: 'Logout' }).click()
    await expect(page).toHaveURL(/\/login$/)
    await expect.poll(() => wsConnections[1].closed).toBe(true)
    await page.waitForTimeout(250)
    expect(wsConnections).toHaveLength(2)
    expect(pollingRequests).toEqual([])

    // Sign back in -> lands on /dashboard with 0 new sockets, then navigating to /orders opens session #3
    await page.getByLabel('Username').fill('manager@coffeeshop.example')
    await page.getByLabel('Password').fill('secret123')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page).toHaveURL(/\/dashboard$/)
    await page.waitForTimeout(250)
    expect(wsConnections).toHaveLength(2)

    await nav.getByRole('link', { name: 'Orders' }).click()
    await expect(page).toHaveURL(/\/orders$/)
    await expect.poll(() => wsConnections.length).toBe(3)
    await expect
      .poll(() =>
        wsConnections[2]?.clientFrames.some((f) => f.startsWith('40'))
      )
      .toBe(true)
    expect(wsConnections[2].closed).toBe(false)

    await page.evaluate(() => {
      window.localStorage.removeItem('token')
    })
    await expect.poll(() => wsConnections[2].closed).toBe(true)
    await page.waitForTimeout(250)
    expect(wsConnections).toHaveLength(3)
    expect(pollingRequests).toEqual([])
  })

  test('attempts WebSocket transport first and falls back to HTTP polling automatically when initial WebSocket upgrade is blocked', async ({
    page,
  }) => {
    const validJwt = createJwt('staff@coffeeshop.example', 3600, false, 2)
    await page.addInitScript((jwt) => {
      window.localStorage.setItem('token', jwt)
    }, validJwt)

    const transportOrder: string[] = []
    let sentNamespaceConnectAck = false
    let deliveredFallbackBroadcast = false
    let resolveNamespaceConnectPost!: () => void
    const namespaceConnectPost = new Promise<void>((resolve) => {
      resolveNamespaceConnectPost = resolve
    })

    page.on('websocket', (ws) => {
      if (ws.url().includes('/ws/socket.io/')) {
        transportOrder.push('websocket')
      }
    })

    await page.route('**/ws/socket.io/**', async (route) => {
      const req = route.request()
      if (req.method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers: CORS_HEADERS })
        return
      }
      const url = new URL(req.url())
      transportOrder.push(`polling:${req.method()}`)
      const sid = url.searchParams.get('sid')

      if (!sid && req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          headers: CORS_HEADERS,
          contentType: 'text/plain; charset=UTF-8',
          body: '0{"sid":"eio-poll-fallback-1","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}',
        })
        return
      }

      if (sid && req.method() === 'POST') {
        if ((req.postData() ?? '').includes('40')) {
          resolveNamespaceConnectPost()
        }
        await route.fulfill({
          status: 200,
          headers: CORS_HEADERS,
          contentType: 'text/plain; charset=UTF-8',
          body: 'ok',
        })
        return
      }

      if (sid && req.method() === 'GET' && !sentNamespaceConnectAck) {
        await namespaceConnectPost
        sentNamespaceConnectAck = true
        deliveredFallbackBroadcast = true
        await route.fulfill({
          status: 200,
          headers: CORS_HEADERS,
          contentType: 'text/plain; charset=UTF-8',
          body: '40{"sid":"sio-poll-fallback-1"}\x1e42["new_order",{"id":404,"status":"pending","created_at":"2026-12-07T16:30:00Z"}]',
        })
        return
      }

      // Hold subsequent long-poll open cleanly until page closes
      await new Promise((resolve) => setTimeout(resolve, 5000))
      await route
        .fulfill({
          status: 200,
          headers: CORS_HEADERS,
          contentType: 'text/plain; charset=UTF-8',
          body: '2',
        })
        .catch(() => {})
    })

    await mockRestApi(page, validJwt)

    await page.goto('/orders')
    await expect(
      page.getByRole('heading', { name: 'Orders', level: 1 })
    ).toBeVisible()

    const politeRegion = page.getByTestId('toast-live-polite')
    await expect(
      politeRegion.locator('[data-toast-variant="default"]', {
        hasText: 'New Order',
      })
    ).toBeVisible({ timeout: 10000 })
    await expect(page.getByRole('rowheader', { name: '404' })).toBeVisible()

    expect(transportOrder[0]).toBe('websocket')
    expect(transportOrder.some((entry) => entry.startsWith('polling:'))).toBe(
      true
    )
    expect(deliveredFallbackBroadcast).toBe(true)
  })
})
