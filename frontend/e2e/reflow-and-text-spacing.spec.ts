import { test, expect, Page } from '@playwright/test'

function createJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url')
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.signature`
}

const MANAGER_TOKEN = createJwt({
  sub: 'manager_alice_coffee_shop_operations',
  is_manager: true,
  exp: Math.floor(Date.now() / 1000) + 3600,
})

const TEXT_SPACING_CSS = `
  * {
    line-height: 1.5 !important;
    letter-spacing: 0.12em !important;
    word-spacing: 0.16em !important;
  }
  p {
    margin-bottom: 2em !important;
  }
`

async function mockAllApis(page: Page) {
  await page.route('**/ws/**', (route) => route.abort())
  await page.route('**/socket.io/**', (route) => route.abort())

  const fulfillJson = (
    body: unknown,
    headers?: Record<string, string>
  ): Parameters<Page['route']>[1] => {
    return (route) => {
      if (route.request().resourceType() === 'document') {
        return route.continue()
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers,
        body: JSON.stringify(body),
      })
    }
  }

  await page.route(
    '**/dashboard/summary',
    fulfillJson({
      totalSales: 1248.5,
      recentOrders: [
        {
          id: 101,
          status: 'pending',
          created_at: '2026-04-10T10:15:00Z',
        },
        {
          id: 102,
          status: 'in_progress',
          created_at: '2026-04-10T11:30:00Z',
        },
      ],
    })
  )

  await page.route(
    (url) => {
      const p = url.pathname.startsWith('/api/')
        ? url.pathname.slice(4)
        : url.pathname
      return p === '/inventory' || p === '/inventory/'
    },
    async (route) => {
      if (route.request().resourceType() === 'document') {
        await route.continue()
        return
      }
      await fulfillJson([
        {
          id: 1,
          name: 'Single Origin Ethiopian Espresso',
          price: 4.5,
          stock: 24,
        },
        { id: 2, name: 'Caramelized Oat Milk Cortado', price: 5.75, stock: 12 },
      ])(route, route.request())
    }
  )

  await page.route(
    '**/orders/101',
    fulfillJson({
      id: 101,
      status: 'pending',
      created_at: '2026-04-10T10:15:00Z',
      items: [
        {
          id: 1,
          product_id: 1,
          quantity: 2,
          product: {
            id: 1,
            name: 'Single Origin Ethiopian Espresso',
            price: 4.5,
            stock: 24,
          },
        },
      ],
    })
  )

  await page.route(
    (url) => {
      const p = url.pathname.startsWith('/api/')
        ? url.pathname.slice(4)
        : url.pathname
      return (p === '/orders' || p === '/orders/') && url.search.length > 0
    },
    fulfillJson(
      [
        {
          id: 101,
          status: 'pending',
          created_at: '2026-04-10T10:15:00Z',
        },
        {
          id: 102,
          status: 'completed',
          created_at: '2026-04-10T11:30:00Z',
        },
      ],
      { 'x-has-more': 'true' }
    )
  )

  await page.route(
    '**/reports/*',
    fulfillJson(
      [
        { id: 1, report_type: 'daily', total_sales: 540.25 },
        { id: 2, report_type: 'daily', total_sales: 708.25 },
      ],
      { 'x-has-more': 'true' }
    )
  )

  await page.route(
    (url) => {
      const p = url.pathname.startsWith('/api/')
        ? url.pathname.slice(4)
        : url.pathname
      return p === '/users' || p === '/users/'
    },
    async (route) => {
      if (route.request().resourceType() === 'document') {
        await route.continue()
        return
      }
      await fulfillJson([
        {
          id: 1,
          username: 'manager_alice_coffee_shop_operations',
          is_manager: true,
        },
        {
          id: 2,
          username: 'barista_supercalifragilistic_username',
          is_manager: false,
        },
      ])(route, route.request())
    }
  )
}

async function setAuthSession(page: Page, authenticated: boolean) {
  await page.addInitScript(
    ({ token, auth }) => {
      if (auth) {
        localStorage.setItem('token', token)
      } else {
        localStorage.removeItem('token')
      }
    },
    { token: MANAGER_TOKEN, auth: authenticated }
  )
}

test.describe('WCAG 2.2 SC 1.4.10 Reflow & SC 1.4.12 Text Spacing at 320x640', () => {
  test.use({ viewport: { width: 320, height: 640 } })

  test('all seven routes have zero horizontal overflow in default and text-spacing modes with 288px inner width', async ({
    page,
  }) => {
    await mockAllApis(page)

    const unauthRoutes = ['/login', '/']
    for (const route of unauthRoutes) {
      await setAuthSession(page, false)
      await page.goto(route)
      await page.waitForLoadState('networkidle')

      for (const applySpacing of [false, true]) {
        if (applySpacing) {
          await page.addStyleTag({ content: TEXT_SPACING_CSS })
        }
        const metrics = await page.evaluate(() => {
          const docScrollWidth = document.documentElement.scrollWidth
          const notifications = document.querySelector(
            'section[aria-label="Notifications"]'
          )
          const notifRect = notifications?.getBoundingClientRect() ?? null
          return {
            docScrollWidth,
            notifLeft: notifRect ? Math.round(notifRect.left) : null,
            notifRight: notifRect ? Math.round(notifRect.right) : null,
          }
        })
        expect(
          metrics.docScrollWidth,
          `${route} (textSpacing=${applySpacing}) docScrollWidth`
        ).toBeLessThanOrEqual(320)
        if (metrics.notifLeft !== null && metrics.notifRight !== null) {
          expect(metrics.notifLeft).toBeGreaterThanOrEqual(16)
          expect(metrics.notifRight).toBeLessThanOrEqual(304)
        }
      }
    }

    const authRoutes = [
      { path: '/dashboard', heading: 'Dashboard' },
      { path: '/orders', heading: 'Orders' },
      { path: '/inventory', heading: 'Inventory' },
      { path: '/reports', heading: 'Sales Reports' },
      { path: '/users', heading: 'User Management' },
    ]

    await setAuthSession(page, true)
    for (const { path, heading } of authRoutes) {
      await page.goto(path)
      await expect(
        page.getByRole('heading', { name: heading, level: 1 })
      ).toBeVisible()

      for (const applySpacing of [false, true]) {
        if (applySpacing) {
          await page.addStyleTag({ content: TEXT_SPACING_CSS })
        }
        const metrics = await page.evaluate(() => {
          const docScrollWidth = document.documentElement.scrollWidth
          const main = document.querySelector('main')
          const firstChild = main?.firstElementChild as HTMLElement | null
          const innerWidth = firstChild
            ? Math.round(firstChild.getBoundingClientRect().width)
            : 0
          const notifications = document.querySelector(
            'section[aria-label="Notifications"]'
          )
          const notifRect = notifications?.getBoundingClientRect() ?? null
          return {
            docScrollWidth,
            innerWidth,
            notifLeft: notifRect ? Math.round(notifRect.left) : null,
            notifRight: notifRect ? Math.round(notifRect.right) : null,
          }
        })
        expect(
          metrics.docScrollWidth,
          `${path} (textSpacing=${applySpacing}) docScrollWidth`
        ).toBeLessThanOrEqual(320)
        expect(
          metrics.innerWidth,
          `${path} (textSpacing=${applySpacing}) innerWidth`
        ).toBe(288)
        if (metrics.notifLeft !== null && metrics.notifRight !== null) {
          expect(metrics.notifLeft).toBeGreaterThanOrEqual(16)
          expect(metrics.notifRight).toBeLessThanOrEqual(304)
        }
      }
    }
  })

  test('/orders stacks table rows into cards, keeps actions inside 320px, and fits OrderDetailModal', async ({
    page,
  }) => {
    await mockAllApis(page)
    await setAuthSession(page, true)
    await page.goto('/orders')
    await expect(
      page.getByRole('heading', { name: 'Orders', level: 1 })
    ).toBeVisible()

    await page.addStyleTag({ content: TEXT_SPACING_CSS })

    const tableMetrics = await page.evaluate(() => {
      const table = document.querySelector('table')
      const tbodyRows = Array.from(document.querySelectorAll('tbody tr'))
      const firstRow = tbodyRows[0]
      const cells = firstRow
        ? Array.from(firstRow.querySelectorAll('th, td')).map((el) => {
            const rect = el.getBoundingClientRect()
            return {
              label: el.getAttribute('data-label'),
              top: Math.round(rect.top),
              right: Math.round(rect.right),
            }
          })
        : []
      const buttons = firstRow
        ? Array.from(firstRow.querySelectorAll('button')).map((b) => ({
            text: b.textContent?.trim(),
            right: Math.round(b.getBoundingClientRect().right),
          }))
        : []
      return {
        docScrollWidth: document.documentElement.scrollWidth,
        tableScrollWidth: table?.scrollWidth ?? 0,
        tableClientWidth: table?.clientWidth ?? 0,
        cells,
        buttons,
      }
    })

    expect(tableMetrics.docScrollWidth).toBeLessThanOrEqual(320)
    expect(tableMetrics.tableScrollWidth).toBeLessThanOrEqual(
      tableMetrics.tableClientWidth
    )
    expect(tableMetrics.cells.length).toBe(4)
    // Verify cells stack vertically (strictly increasing top coordinate)
    for (let i = 1; i < tableMetrics.cells.length; i++) {
      expect(tableMetrics.cells[i].top).toBeGreaterThan(
        tableMetrics.cells[i - 1].top
      )
      expect(tableMetrics.cells[i].right).toBeLessThanOrEqual(320)
    }
    expect(tableMetrics.buttons.length).toBe(2)
    for (const btn of tableMetrics.buttons) {
      expect(btn.right).toBeLessThanOrEqual(320)
    }

    // Open OrderDetailModal and verify zero internal overflow and bounds within [0, 320]
    await page
      .locator('tbody tr')
      .first()
      .getByRole('button', { name: 'View' })
      .click()
    const dialog = page.getByRole('dialog', { name: 'Order #101' })
    await expect(dialog).toBeVisible()

    const dialogMetrics = await dialog.evaluate((el) => {
      const card = el.firstElementChild as HTMLElement | null
      const cardRect = card?.getBoundingClientRect()
      return {
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
        cardLeft: cardRect ? Math.round(cardRect.left) : -1,
        cardRight: cardRect ? Math.round(cardRect.right) : 999,
      }
    })

    expect(dialogMetrics.scrollWidth).toBe(dialogMetrics.clientWidth)
    expect(dialogMetrics.cardLeft).toBeGreaterThanOrEqual(0)
    expect(dialogMetrics.cardRight).toBeLessThanOrEqual(320)
  })

  test('active toast cards stay within [16px, 304px] horizontal bounds on 320px viewport', async ({
    page,
  }) => {
    await mockAllApis(page)
    await setAuthSession(page, true)
    await page.goto('/orders')
    await expect(
      page.getByRole('heading', { name: 'Orders', level: 1 })
    ).toBeVisible()

    // Trigger destructive toast by submitting empty cart
    await page.getByRole('button', { name: 'Create Order' }).click()
    const toastCard = page.locator('[data-toast-id]').first()
    await expect(toastCard).toBeVisible()

    const bounds = await toastCard.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      return {
        left: Math.round(rect.left),
        right: Math.round(rect.right),
      }
    })

    expect(bounds.left).toBeGreaterThanOrEqual(16)
    expect(bounds.right).toBeLessThanOrEqual(304)
  })
})
