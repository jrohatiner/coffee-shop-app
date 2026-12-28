import { expect, Page, test } from '@playwright/test'

type MockOrder = {
  id: number
  status: string
  created_at: string
  items: { id: number; quantity: number; product: { name: string } }[]
}

const INITIAL_PRODUCTS = [
  { id: 1, name: 'Espresso', price: 3.5, stock: 25 },
  { id: 2, name: 'Cappuccino', price: 4.75, stock: 18 },
  { id: 3, name: 'Cold Brew', price: 4.25, stock: 12 },
]

const INITIAL_ORDERS: MockOrder[] = [
  {
    id: 101,
    status: 'pending',
    created_at: '2026-11-18T09:15:00.000Z',
    items: [
      { id: 1, quantity: 2, product: { name: 'Espresso' } },
      { id: 2, quantity: 1, product: { name: 'Cappuccino' } },
    ],
  },
  {
    id: 102,
    status: 'in_progress',
    created_at: '2026-11-18T09:30:00.000Z',
    items: [{ id: 3, quantity: 1, product: { name: 'Cold Brew' } }],
  },
  {
    id: 103,
    status: 'completed',
    created_at: '2026-11-18T09:45:00.000Z',
    items: [{ id: 4, quantity: 3, product: { name: 'Espresso' } }],
  },
]

function createMockJwt(): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' })
  ).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'barista@coffeeshop.example',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  ).toString('base64url')
  return `${header}.${payload}.mock-signature`
}

const API_PREFIXES = ['/orders', '/inventory']

function getApiPath(url: URL): string | null {
  const pathname = url.pathname.replace(/\/+$/, '') || '/'
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    const stripped = pathname.slice(4).replace(/\/+$/, '')
    return stripped || '/'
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

async function setupOrdersPage(
  page: Page,
  initialOrders: MockOrder[] = INITIAL_ORDERS
) {
  let currentOrders = structuredClone(initialOrders)
  const token = createMockJwt()

  await page.addInitScript((jwt) => {
    window.localStorage.setItem('token', jwt)
  }, token)

  await page.route('**/ws/**', async (route) => {
    await route.abort()
  })

  await page.route(
    (url) => getApiPath(url) === '/inventory',
    async (route) => {
      if (route.request().resourceType() === 'document') {
        await route.fallback()
        return
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(INITIAL_PRODUCTS),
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
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON()
        const created: MockOrder = {
          id: 104,
          status: body.status ?? 'pending',
          created_at: '2026-11-18T10:00:00.000Z',
          items: (body.items ?? []).map(
            (item: { product_id: number; quantity: number }, idx: number) => ({
              id: 10 + idx,
              quantity: item.quantity,
              product: {
                name:
                  INITIAL_PRODUCTS.find((p) => p.id === item.product_id)
                    ?.name ?? 'Item',
              },
            })
          ),
        }
        currentOrders = [created, ...currentOrders]
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify(created),
        })
        return
      }

      const requestUrl = new URL(route.request().url())
      const statusParam = requestUrl.searchParams.get('status')
      const filteredOrders = statusParam
        ? currentOrders.filter((o) => o.status === statusParam)
        : currentOrders

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'x-has-more': 'false' },
        body: JSON.stringify(filteredOrders),
      })
    }
  )

  await page.route(
    (url) => /^\/orders\/\d+$/.test(getApiPath(url) ?? ''),
    async (route) => {
      if (route.request().resourceType() === 'document') {
        await route.fallback()
        return
      }
      const requestUrl = new URL(route.request().url())
      const orderId = Number(requestUrl.pathname.split('/').pop())
      const found = currentOrders.find((o) => o.id === orderId)
      if (!found) {
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'Order not found' }),
        })
        return
      }
      if (route.request().method() === 'PUT') {
        const nextStatus = requestUrl.searchParams.get('status') ?? found.status
        const updated: MockOrder = { ...found, status: nextStatus }
        currentOrders = currentOrders.map((o) =>
          o.id === orderId ? updated : o
        )
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(updated),
        })
        return
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(found),
      })
    }
  )

  await page.route(
    (url) => /^\/orders\/\d+\/cancel$/.test(getApiPath(url) ?? ''),
    async (route) => {
      if (route.request().resourceType() === 'document') {
        await route.fallback()
        return
      }
      const match = route
        .request()
        .url()
        .match(/\/orders\/(\d+)\/cancel$/)
      const orderId = match ? Number(match[1]) : -1
      currentOrders = currentOrders.map((o) =>
        o.id === orderId ? { ...o, status: 'cancelled' } : o
      )
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true }),
      })
    }
  )

  await page.goto('/orders')
  await expect(
    page.getByRole('heading', { name: 'Orders', level: 1 })
  ).toBeVisible()

  return {
    setOrders: (nextOrders: MockOrder[]) => {
      currentOrders = structuredClone(nextOrders)
    },
  }
}

test.describe('Orders page OrderDetailModal accessibility & keyboard navigation', () => {
  test('exposes modal dialog role, accessible name via aria-labelledby, and moves initial focus inside dialog', async ({
    page,
  }) => {
    await setupOrdersPage(page)

    await expect(page.getByRole('dialog')).toHaveCount(0)

    const secondOrderRow = page.locator('tbody tr', { hasText: '102' })
    const viewButton = secondOrderRow.getByRole('button', { name: 'View' })
    await viewButton.focus()
    await viewButton.click()

    const dialog = page.getByRole('dialog', { name: 'Order #102' })
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveAttribute('aria-modal', 'true')

    const labelledBy = await dialog.getAttribute('aria-labelledby')
    expect(labelledBy).toBeTruthy()

    const heading = dialog.getByRole('heading', {
      name: 'Order #102',
      level: 2,
    })
    await expect(heading).toHaveAttribute('id', labelledBy!)

    const closeButton = dialog.getByRole('button', { name: 'Close' })
    await expect(closeButton).toBeFocused()
    await expect(closeButton).toHaveClass(/hover:bg-surface-hover/)

    // Verify p-0 on <dialog> and backdrop:bg-surface-backdrop (30% black) on ::backdrop
    const styles = await dialog.evaluate((el) => {
      const dialogStyle = window.getComputedStyle(el)
      const backdropStyle = window.getComputedStyle(el, '::backdrop')
      return {
        padding: dialogStyle.padding,
        backdropBg: backdropStyle.backgroundColor,
      }
    })
    expect(styles.padding).toBe('0px')
    const rgbaMatch = styles.backdropBg.match(
      /^rgba\(\s*0,\s*0,\s*0,\s*([0-9.]+)\s*\)$/
    )
    const srgbMatch = styles.backdropBg.match(
      /^color\(srgb\s+0\s+0\s+0\s*\/\s*([0-9.]+)\)$/
    )
    const backdropAlpha = Number(rgbaMatch?.[1] ?? srgbMatch?.[1])
    expect(rgbaMatch || srgbMatch).toBeTruthy()
    expect(backdropAlpha).toBeCloseTo(0.3, 2)
  })

  test('traps Tab and Shift+Tab focus within the open modal and prevents focusing background controls', async ({
    page,
  }) => {
    await setupOrdersPage(page)

    const firstViewButton = page
      .locator('tbody tr', { hasText: '101' })
      .getByRole('button', { name: 'View' })
    await firstViewButton.click()

    const dialog = page.getByRole('dialog', { name: 'Order #101' })
    await expect(dialog).toBeVisible()

    // Press Tab repeatedly (more times than total background controls in nav + main)
    for (let i = 0; i < 16; i++) {
      await page.keyboard.press('Tab')
      const activeInsideModal = await page.evaluate(() => {
        const dlg = document.querySelector('dialog')
        const active = document.activeElement
        // In automated headless browsers, cycling a single-control native <dialog> may briefly pass through body/documentElement
        // between top-layer wrap cycles, but MUST NEVER focus any background control outside <dialog>.
        const isBackgroundElement =
          active !== null &&
          active !== document.body &&
          active !== document.documentElement &&
          !dlg?.contains(active)
        return {
          isBackgroundElement,
          activeTag: active?.tagName,
          activeText: active?.textContent?.trim(),
        }
      })
      expect(activeInsideModal.isBackgroundElement).toBe(false)
    }

    // Also verify Shift+Tab never reaches background controls
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Shift+Tab')
      const isBackgroundFocused = await page.evaluate(() => {
        const dlg = document.querySelector('dialog')
        const active = document.activeElement
        return (
          active !== null &&
          active !== document.body &&
          active !== document.documentElement &&
          !dlg?.contains(active)
        )
      })
      expect(isBackgroundFocused).toBe(false)
    }
  })

  test('dismisses on Escape and restores focus to the triggering View button', async ({
    page,
  }) => {
    await setupOrdersPage(page)

    const row = page.locator('tbody tr', { hasText: '102' })
    const viewButton = row.getByRole('button', { name: 'View' })
    await viewButton.focus()
    await page.keyboard.press('Enter')

    const dialog = page.getByRole('dialog', { name: 'Order #102' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused()

    await page.keyboard.press('Escape')

    await expect(dialog).toHaveCount(0)
    await expect(viewButton).toBeFocused()
  })

  test('dismisses on backdrop click outside card, ignores clicks inside card, and restores focus', async ({
    page,
  }) => {
    await setupOrdersPage(page)

    const row = page.locator('tbody tr', { hasText: '101' })
    const viewButton = row.getByRole('button', { name: 'View' })
    await viewButton.click()

    const dialog = page.getByRole('dialog', { name: 'Order #101' })
    await expect(dialog).toBeVisible()

    // Clicking inside the dialog card content must NOT close the modal
    await dialog.getByText('Status: Pending').click()
    await expect(dialog).toBeVisible()

    // Clicking on the backdrop outside the dialog bounding box MUST close the modal and restore focus
    const box = await dialog.boundingBox()
    expect(box).not.toBeNull()
    await page.mouse.click(Math.max(5, box!.x - 40), Math.max(5, box!.y - 40))

    await expect(dialog).toHaveCount(0)
    await expect(viewButton).toBeFocused()
  })

  test('dismisses via Close button, restores focus, and handles disconnected trigger gracefully', async ({
    page,
  }) => {
    await setupOrdersPage(page)

    const row = page.locator('tbody tr', { hasText: '103' })
    const viewButton = row.getByRole('button', { name: 'View' })
    await viewButton.click()

    const dialog = page.getByRole('dialog', { name: 'Order #103' })
    await expect(dialog).toBeVisible()

    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(viewButton).toBeFocused()

    // Reopen and simulate row removal while open (e.g., live refresh removing the trigger node)
    await viewButton.click()
    await expect(dialog).toBeVisible()
    await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('tbody tr'))
      const targetRow = rows.find((r) => r.textContent?.includes('103'))
      targetRow?.remove()
    })

    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
  })

  test('preserves order creation and order cancellation workflows on /orders', async ({
    page,
  }) => {
    await setupOrdersPage(page)

    // Create a new order
    await page.getByRole('spinbutton').first().fill('2')
    await page.getByRole('button', { name: 'Create Order' }).click()

    const createdRow = page.locator('tbody tr', { hasText: '104' })
    await expect(createdRow).toBeVisible()

    // View the newly created order in the refactored native <dialog>
    await createdRow.getByRole('button', { name: 'View' }).click()
    const dialog = page.getByRole('dialog', { name: 'Order #104' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('Espresso × 2')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)

    // Cancel an order via confirmation dialog
    const pendingRow = page.locator('tbody tr', { hasText: '101' })
    await pendingRow.getByRole('button', { name: 'Cancel' }).click()
    const cancelDialog = page.getByRole('dialog', {
      name: 'Cancel order #101?',
    })
    await expect(cancelDialog).toBeVisible()
    await expect(
      cancelDialog.getByRole('button', { name: 'Keep Order' })
    ).toBeFocused()
    await cancelDialog.getByRole('button', { name: 'Cancel Order' }).click()
    await expect(pendingRow).toContainText('Cancelled')
  })

  test('fits 320x640 viewport without horizontal overflow, preserves 12px Close separation, and shows native 2px skip-link outline', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await setupOrdersPage(page)

    // Keyboard focus on skip link shows native 2px solid outline
    await page.keyboard.press('Tab')
    const skipLinkStyle = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null
      const cs = el ? window.getComputedStyle(el) : null
      return {
        text: el?.textContent?.trim(),
        outlineStyle: cs?.outlineStyle,
        outlineWidth: cs?.outlineWidth,
        outlineOffset: cs?.outlineOffset,
      }
    })
    expect(skipLinkStyle).toEqual({
      text: 'Skip to main content',
      outlineStyle: 'solid',
      outlineWidth: '2px',
      outlineOffset: '2px',
    })

    // Open OrderDetailModal and verify 320px containment + 12px Close button separation
    const row = page.locator('tbody tr', { hasText: '101' })
    await row.getByRole('button', { name: 'View' }).click()

    const dialog = page.getByRole('dialog', { name: 'Order #101' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('Espresso × 2')).toBeVisible()

    const metrics = await page.evaluate(() => {
      const main = document.getElementById('main-content')
      const routeRoot = main?.firstElementChild as HTMLElement | null
      const dlg = document.querySelector('dialog')
      const card = dlg?.firstElementChild as HTMLElement | null
      const ul = dlg?.querySelector('ul')
      const contentBottomEl =
        (ul?.nextElementSibling as HTMLElement | null) ?? ul
      const closeBtn = dlg?.querySelector('button')
      return {
        scrollWidth: document.documentElement.scrollWidth,
        routeContentWidth: routeRoot
          ? Math.round(routeRoot.getBoundingClientRect().width)
          : null,
        closeButtonGap:
          closeBtn && contentBottomEl
            ? Math.round(
                closeBtn.getBoundingClientRect().top -
                  contentBottomEl.getBoundingClientRect().bottom
              )
            : null,
        closeButtonWidth: closeBtn?.getBoundingClientRect().width ?? 0,
        cardInnerWidth: card ? card.clientWidth - 32 : 0,
      }
    })

    expect(metrics.scrollWidth).toBeLessThanOrEqual(320)
    expect(metrics.routeContentWidth).toBe(288)
    expect(metrics.closeButtonGap).toBe(12)
    expect(metrics.closeButtonWidth).toBeGreaterThan(0)
    expect(metrics.closeButtonWidth).toBeLessThan(metrics.cardInnerWidth)
  })

  test('preserves keyboard focus across OrderDetailModal Start, Complete, and Cancel transitions', async ({
    page,
  }) => {
    await setupOrdersPage(page)

    // Open Order #101 (pending)
    const row101 = page.locator('tbody tr', { hasText: '101' })
    await row101.getByRole('button', { name: 'View' }).click()

    const dialog101 = page.getByRole('dialog', { name: 'Order #101' })
    await expect(dialog101).toBeVisible()

    // Activate Start via keyboard -> focus moves to Complete
    const startBtn = dialog101.getByRole('button', { name: 'Start order #101' })
    await startBtn.focus()
    await page.keyboard.press('Enter')

    const completeBtn = dialog101.getByRole('button', {
      name: 'Complete order #101',
    })
    await expect(completeBtn).toBeVisible()
    await expect(completeBtn).toBeFocused()

    // Activate Complete via keyboard -> focus moves to Close
    await page.keyboard.press('Enter')
    const closeBtn101 = dialog101.getByRole('button', { name: 'Close' })
    await expect(closeBtn101).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(dialog101).toHaveCount(0)

    // Open Order #102 (in_progress) and activate Cancel -> focus moves to Close
    const row102 = page.locator('tbody tr', { hasText: '102' })
    await row102.getByRole('button', { name: 'View' }).click()

    const dialog102 = page.getByRole('dialog', { name: 'Order #102' })
    await expect(dialog102).toBeVisible()

    const cancelBtn = dialog102.getByRole('button', {
      name: 'Cancel order #102',
    })
    await cancelBtn.focus()
    await page.keyboard.press('Enter')

    const closeBtn102 = dialog102.getByRole('button', { name: 'Close' })
    await expect(closeBtn102).toBeFocused()
  })

  test('moves focus to an adjacent row or #orders-heading when a status filter removes the viewed row', async ({
    page,
  }) => {
    const pendingOrders: MockOrder[] = [
      {
        id: 201,
        status: 'pending',
        created_at: '2026-11-18T10:30:00.000Z',
        items: [{ id: 1, quantity: 1, product: { name: 'Espresso' } }],
      },
      {
        id: 202,
        status: 'pending',
        created_at: '2026-11-18T10:20:00.000Z',
        items: [{ id: 2, quantity: 1, product: { name: 'Cappuccino' } }],
      },
      {
        id: 203,
        status: 'pending',
        created_at: '2026-11-18T10:10:00.000Z',
        items: [{ id: 3, quantity: 1, product: { name: 'Cold Brew' } }],
      },
    ]
    await setupOrdersPage(page, pendingOrders)

    await page.locator('#orders-status-filter').selectOption('pending')
    await expect(page.locator('tbody tr')).toHaveCount(3)

    // 1. Start first row (#201) -> filtered out -> focus moves to next row (#202) View button
    await page.getByRole('button', { name: 'View order #201' }).click()
    const dialog201 = page.getByRole('dialog', { name: 'Order #201' })
    await expect(dialog201).toBeVisible()
    await dialog201.getByRole('button', { name: 'Start order #201' }).focus()
    await page.keyboard.press('Enter')

    await expect(dialog201).toHaveCount(0)
    const view202 = page.getByRole('button', { name: 'View order #202' })
    await expect(view202).toBeFocused()

    // 2. Cancel last row (#203) -> filtered out -> focus moves to previous row (#202) View button
    await page.getByRole('button', { name: 'View order #203' }).click()
    const dialog203 = page.getByRole('dialog', { name: 'Order #203' })
    await expect(dialog203).toBeVisible()
    await dialog203.getByRole('button', { name: 'Cancel order #203' }).focus()
    await page.keyboard.press('Enter')

    await expect(dialog203).toHaveCount(0)
    await expect(view202).toBeFocused()

    // 3. Start final remaining row (#202) -> filtered out -> focus moves to #orders-heading
    await view202.click()
    const dialog202 = page.getByRole('dialog', { name: 'Order #202' })
    await expect(dialog202).toBeVisible()
    await dialog202.getByRole('button', { name: 'Start order #202' }).focus()
    await page.keyboard.press('Enter')

    await expect(dialog202).toHaveCount(0)
    await expect(page.locator('#orders-heading')).toBeFocused()
  })
})
