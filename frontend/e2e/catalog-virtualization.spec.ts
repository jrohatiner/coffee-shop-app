import { expect, Page, test } from '@playwright/test'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': '*',
  'Access-Control-Expose-Headers': 'x-has-more, x-next-cursor',
}

function createMockJwt(is_manager = true, user_id = 1): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' })
  ).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'manager@coffeeshop.example',
      user_id,
      is_manager,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  ).toString('base64url')
  return `${header}.${payload}.mock-signature`
}

function buildCatalog(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    id: idx + 1,
    name: `Catalog Drink #${idx + 1}`,
    price: Number((3.25 + (idx % 8) * 0.25).toFixed(2)),
    stock: 15 + (idx % 40),
  }))
}

async function setupLargeCatalogRoutes(
  page: Page,
  count = 500,
  paginateInventory = true
) {
  const catalog = buildCatalog(count)
  const token = createMockJwt()

  await page.addInitScript((jwt) => {
    window.localStorage.setItem('token', jwt)
  }, token)

  await page.route('**/ws/**', async (route) => {
    await route.abort()
  })

  const getApiPath = (url: URL): string | null => {
    const pathname = url.pathname.replace(/\/+$/, '') || '/'
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      const stripped = pathname.slice(4) || '/'
      return stripped.length > 1 ? stripped.replace(/\/+$/, '') : stripped
    }
    if (url.origin === 'http://localhost:8000') {
      return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
    }
    return null
  }

  await page.route(
    (url) => getApiPath(url) === '/inventory',
    async (route) => {
      if (route.request().resourceType() === 'document') {
        await route.fallback()
        return
      }
      if (route.request().method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers: CORS_HEADERS })
        return
      }
      const reqUrl = new URL(route.request().url())
      if (paginateInventory) {
        const limit = Number(reqUrl.searchParams.get('limit') ?? '20')
        const cursorParam = reqUrl.searchParams.get('cursor')
        const offset = cursorParam
          ? Number(cursorParam)
          : Number(reqUrl.searchParams.get('offset') ?? '0')
        const pageItems = catalog.slice(offset, offset + limit)
        const hasMore = offset + limit < catalog.length
        await route.fulfill({
          status: 200,
          headers: {
            ...CORS_HEADERS,
            'x-has-more': String(hasMore),
            ...(hasMore ? { 'x-next-cursor': String(offset + limit) } : {}),
          },
          contentType: 'application/json',
          body: JSON.stringify(pageItems),
        })
        return
      }
      await route.fulfill({
        status: 200,
        headers: { ...CORS_HEADERS, 'x-has-more': 'false' },
        contentType: 'application/json',
        body: JSON.stringify(catalog),
      })
    }
  )

  await page.route(
    (url) => getApiPath(url) === '/orders',
    async (route) => {
      if (route.request().resourceType() === 'document') {
        await route.fallback()
        return
      }
      if (route.request().method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers: CORS_HEADERS })
        return
      }
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON()
        await route.fulfill({
          status: 201,
          headers: CORS_HEADERS,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 901,
            status: body.status ?? 'pending',
            created_at: '2026-11-20T10:00:00.000Z',
            items: (body.items ?? []).map(
              (
                item: { product_id: number; quantity: number },
                idx: number
              ) => ({
                id: idx + 1,
                product_id: item.product_id,
                quantity: item.quantity,
                product: catalog.find((p) => p.id === item.product_id),
              })
            ),
          }),
        })
        return
      }
      await route.fulfill({
        status: 200,
        headers: { ...CORS_HEADERS, 'x-has-more': 'false' },
        contentType: 'application/json',
        body: JSON.stringify([]),
      })
    }
  )
}

test.describe('500-product catalog pagination and windowing', () => {
  test('/inventory mounts at most 20 ProductRow fieldsets at 500 products and preserves unsaved drafts across pages', async ({
    page,
  }) => {
    await setupLargeCatalogRoutes(page, 500)
    await page.goto('/inventory', { waitUntil: 'domcontentloaded' })

    await expect(page.locator('fieldset')).toHaveCount(20)
    await expect(
      page.locator('main [role="status"]', {
        hasText: 'Page 1 · Showing 20 products',
      })
    ).toBeVisible()

    const firstFieldset = page.locator('fieldset').first()
    await expect(firstFieldset.locator('legend')).toHaveText('Catalog Drink #1')
    const firstNameInput = firstFieldset.getByLabel('Name')
    await firstNameInput.fill('Seasonal Reserve #1')

    const nextButton = page.getByRole('button', { name: 'Next', exact: true })
    const prevButton = page.getByRole('button', {
      name: 'Previous',
      exact: true,
    })
    await expect(prevButton).toBeDisabled()
    await expect(nextButton).toBeEnabled()

    await nextButton.click()
    await expect(page.locator('fieldset')).toHaveCount(20)
    await expect(page.locator('fieldset').first().locator('legend')).toHaveText(
      'Catalog Drink #21'
    )
    await expect(
      page.locator('main [role="status"]', {
        hasText: 'Page 2 · Showing 20 products',
      })
    ).toBeVisible()

    await prevButton.click()
    await expect(page.locator('fieldset').first().locator('legend')).toHaveText(
      'Catalog Drink #1'
    )
    await expect(
      page.locator('fieldset').first().getByLabel('Name')
    ).toHaveValue('Seasonal Reserve #1')
  })

  test('/orders mounts <= 15 ProductPickerRow subtrees inside max-h-80 at 500 products while preserving full scroll height and off-screen cart selections', async ({
    page,
  }) => {
    await setupLargeCatalogRoutes(page, 500, false)
    await page.goto('/orders', { waitUntil: 'domcontentloaded' })

    const pickerScroller = page.locator('div.max-h-80')
    await expect(pickerScroller).toBeVisible()

    const initialMetrics = await pickerScroller.evaluate((el) => ({
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      mountedQtyInputs: el.querySelectorAll('input[type="number"]').length,
    }))

    expect(initialMetrics.clientHeight).toBeLessThanOrEqual(320)
    expect(initialMetrics.mountedQtyInputs).toBeGreaterThan(0)
    expect(initialMetrics.mountedQtyInputs).toBeLessThanOrEqual(15)
    expect(initialMetrics.scrollHeight).toBeGreaterThan(30_000)

    // Add item #1 at top
    await pickerScroller.locator('input[type="number"]').first().fill('2')
    await expect(page.locator('main ul')).toContainText('Catalog Drink #1')
    await expect(page.locator('main ul')).toContainText('× 2')

    // Scroll mid-catalog and verify windowing mounts <= 15 rows and keeps scrollHeight stable
    await pickerScroller.evaluate((el) => {
      el.scrollTop = 14_000
    })
    await expect(pickerScroller).toContainText('Catalog Drink #201')

    const midMetrics = await pickerScroller.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      mountedQtyInputs: el.querySelectorAll('input[type="number"]').length,
    }))
    expect(midMetrics.mountedQtyInputs).toBeLessThanOrEqual(15)
    expect(
      Math.abs(midMetrics.scrollHeight - initialMetrics.scrollHeight)
    ).toBeLessThanOrEqual(16)

    // Select quantity on mid-catalog row and verify off-screen cart selection is preserved
    const row201 = pickerScroller
      .locator('div.border.rounded.p-2')
      .filter({ hasText: 'Catalog Drink #201' })
      .first()
    await row201.locator('input[type="number"]').fill('1')

    await expect(page.locator('main ul')).toContainText('Catalog Drink #1')
    await expect(page.locator('main ul')).toContainText('Catalog Drink #201')
  })
})
