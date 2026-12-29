import { expect, Page, test } from '@playwright/test'

function createMockJwt(): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' })
  ).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'manager@coffeeshop.example',
      is_manager: true,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  ).toString('base64url')
  return `${header}.${payload}.mock-signature`
}

const COLLIDING_STATIC_HTML =
  '<!DOCTYPE html><html><head><title>Static Page</title></head><body><main>Static HTML response</main></body></html>'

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

async function authenticateAndMockHtmlPayloads(page: Page) {
  const token = createMockJwt()
  await page.addInitScript((jwt) => {
    window.localStorage.setItem('token', jwt)
  }, token)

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
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: COLLIDING_STATIC_HTML,
      })
    }
  )
}

test.describe('HTML gateway payload guards across POS routes', () => {
  test('renders FormErrorBanner alerts with zero uncaught errors and keeps Navbar accessible when API returns HTML', async ({
    page,
  }) => {
    await authenticateAndMockHtmlPayloads(page)

    const uncaughtErrors: string[] = []
    page.on('pageerror', (err) => {
      uncaughtErrors.push(err.message)
    })

    // Dashboard
    await page.goto('/dashboard')
    await expect(
      page.getByRole('navigation', { name: 'Primary' })
    ).toBeVisible()
    await expect(
      page.getByRole('heading', { name: 'Dashboard', level: 1 })
    ).toBeVisible()
    await expect(page.locator('main [role="alert"]')).toContainText(
      'Invalid dashboard summary response from server'
    )

    // Orders (fetches both /orders and /inventory)
    await page.getByRole('link', { name: 'Orders' }).click()
    await expect(page).toHaveURL(/\/orders$/)
    await expect(
      page.getByRole('heading', { name: 'Orders', level: 1 })
    ).toBeVisible()
    await expect(page.locator('main [role="alert"]')).toHaveCount(2)
    await expect(page.locator('main')).toContainText(
      'Invalid products response from server'
    )
    await expect(page.locator('main')).toContainText(
      'Invalid orders response from server'
    )

    // Inventory
    await page.getByRole('link', { name: 'Inventory' }).click()
    await expect(page).toHaveURL(/\/inventory$/)
    await expect(
      page.getByRole('heading', { name: 'Inventory', level: 1 })
    ).toBeVisible()
    await expect(page.locator('main [role="alert"]')).toContainText(
      'Invalid inventory response from server'
    )

    // Users
    await page.getByRole('link', { name: 'Users' }).click()
    await expect(page).toHaveURL(/\/users$/)
    await expect(
      page.getByRole('heading', { name: 'User Management', level: 1 })
    ).toBeVisible()
    await expect(page.locator('main [role="alert"]')).toContainText(
      'Invalid users response from server'
    )

    expect(uncaughtErrors).toEqual([])
  })
})
