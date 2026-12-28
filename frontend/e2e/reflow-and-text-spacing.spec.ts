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
    /\/dashboard\/summary\/?$/,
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
      const p = url.pathname.replace(/^\/api/, '')
      return p === '/inventory' || p === '/inventory/'
    },
    fulfillJson([
      {
        id: 1,
        name: 'Single Origin Ethiopian Espresso',
        price: 4.5,
        stock: 24,
      },
      { id: 2, name: 'Caramelized Oat Milk Cortado', price: 5.75, stock: 12 },
    ])
  )

  await page.route(
    /\/orders\/101\/?$/,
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
      const p = url.pathname.replace(/^\/api/, '')
      return p === '/orders' || p === '/orders/'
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
    /\/reports\/[^/?]+\/?(?:\?.*)?$/,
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
      const p = url.pathname.replace(/^\/api/, '')
      return p === '/users' || p === '/users/'
    },
    fulfillJson([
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
    ])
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
    expect(tableMetrics.cells.length).toBe(5)
    // Verify cells stack vertically (strictly increasing top coordinate)
    for (let i = 1; i < tableMetrics.cells.length; i++) {
      expect(tableMetrics.cells[i].top).toBeGreaterThan(
        tableMetrics.cells[i - 1].top
      )
      expect(tableMetrics.cells[i].right).toBeLessThanOrEqual(320)
    }
    expect(tableMetrics.buttons.length).toBe(3)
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

test.describe('CSS container query reflow on desktop 1280x720 viewport', () => {
  test.use({ viewport: { width: 1280, height: 720 } })

  test('/orders switches Table to stacked cards in a 360px container and OrderCreator to 1 column in a narrow container', async ({
    page,
  }) => {
    await mockAllApis(page)
    await setAuthSession(page, true)
    await page.goto('/orders')
    await expect(
      page.getByRole('heading', { name: 'Orders', level: 1 })
    ).toBeVisible()
    await expect(page.locator('tbody tr').first()).toBeVisible()

    // Full-width desktop: tabular layout and 2-column OrderCreator grid
    const desktopMetrics = await page.evaluate(() => {
      const wrapper = document.querySelector(
        '.table-reflow-container'
      ) as HTMLElement | null
      const table = wrapper?.querySelector('table') as HTMLElement | null
      const thead = table?.querySelector('thead') as HTMLElement | null
      const firstRow = table?.querySelector('tbody tr')
      const cells = firstRow
        ? Array.from(firstRow.querySelectorAll('th, td')).map((el) => ({
            top: Math.round(el.getBoundingClientRect().top),
            beforeContent: getComputedStyle(el, '::before').content,
          }))
        : []
      const creatorGrid = document.querySelector(
        '.order-creator-grid'
      ) as HTMLElement | null
      const creatorCols = creatorGrid
        ? getComputedStyle(creatorGrid).gridTemplateColumns.trim().split(/\s+/)
            .length
        : 0
      return {
        colorScheme: getComputedStyle(document.documentElement).colorScheme,
        hasWrapper: Boolean(wrapper),
        tableDisplay: table ? getComputedStyle(table).display : '',
        theadDisplay: thead ? getComputedStyle(thead).display : '',
        cells,
        creatorCols,
      }
    })

    expect(desktopMetrics.colorScheme).toBe('light')
    expect(desktopMetrics.hasWrapper).toBe(true)
    expect(desktopMetrics.tableDisplay).toBe('table')
    expect(desktopMetrics.theadDisplay).toBe('table-header-group')
    expect(desktopMetrics.cells.length).toBe(5)
    for (let i = 1; i < desktopMetrics.cells.length; i++) {
      expect(
        Math.abs(desktopMetrics.cells[i].top - desktopMetrics.cells[0].top)
      ).toBeLessThanOrEqual(4)
      expect(desktopMetrics.cells[i].beforeContent).toBe('none')
    }
    expect(desktopMetrics.creatorCols).toBe(2)

    // Constrain table wrapper to 360px and OrderCreator container to 480px on 1280x720 desktop viewport
    await page.evaluate(() => {
      const tableWrapper = document.querySelector(
        '.table-reflow-container'
      ) as HTMLElement | null
      if (tableWrapper) {
        tableWrapper.style.width = '360px'
        tableWrapper.style.maxWidth = '360px'
      }
      const creatorContainer = document.querySelector(
        '.order-creator-container'
      ) as HTMLElement | null
      if (creatorContainer) {
        creatorContainer.style.width = '480px'
        creatorContainer.style.maxWidth = '480px'
      }
    })

    const constrainedMetrics = await page.evaluate(() => {
      const wrapper = document.querySelector(
        '.table-reflow-container'
      ) as HTMLElement | null
      const table = wrapper?.querySelector('table') as HTMLElement | null
      const firstRow = table?.querySelector('tbody tr')
      const wrapperRect = wrapper?.getBoundingClientRect()
      const cells = firstRow
        ? Array.from(firstRow.querySelectorAll('th, td')).map((el) => {
            const rect = el.getBoundingClientRect()
            return {
              label: el.getAttribute('data-label'),
              top: Math.round(rect.top),
              right: Math.round(rect.right),
              beforeContent: getComputedStyle(el, '::before').content,
            }
          })
        : []
      const creatorGrid = document.querySelector(
        '.order-creator-grid'
      ) as HTMLElement | null
      const creatorCols = creatorGrid
        ? getComputedStyle(creatorGrid).gridTemplateColumns.trim().split(/\s+/)
            .length
        : 0
      return {
        wrapperWidth: wrapperRect ? Math.round(wrapperRect.width) : 0,
        wrapperRight: wrapperRect ? Math.round(wrapperRect.right) : 0,
        wrapperScrollWidth: wrapper?.scrollWidth ?? 0,
        tableDisplay: table ? getComputedStyle(table).display : '',
        tableScrollWidth: table?.scrollWidth ?? 0,
        tableClientWidth: table?.clientWidth ?? 0,
        cells,
        creatorCols,
      }
    })

    expect(constrainedMetrics.wrapperWidth).toBe(360)
    expect(constrainedMetrics.wrapperScrollWidth).toBeLessThanOrEqual(360)
    expect(constrainedMetrics.tableDisplay).toBe('block')
    expect(constrainedMetrics.tableScrollWidth).toBeLessThanOrEqual(
      constrainedMetrics.tableClientWidth
    )
    expect(constrainedMetrics.cells.length).toBe(5)
    for (let i = 0; i < constrainedMetrics.cells.length; i++) {
      expect(constrainedMetrics.cells[i].right).toBeLessThanOrEqual(
        constrainedMetrics.wrapperRight + 1
      )
      expect(constrainedMetrics.cells[i].beforeContent).toBe(
        `"${constrainedMetrics.cells[i].label}"`
      )
      if (i > 0) {
        expect(constrainedMetrics.cells[i].top).toBeGreaterThan(
          constrainedMetrics.cells[i - 1].top
        )
      }
    }
    expect(constrainedMetrics.creatorCols).toBe(1)
  })

  test('/reports and /dashboard switch cleanly between tabular desktop layout and stacked cards in a 360px container', async ({
    page,
  }) => {
    await mockAllApis(page)
    await setAuthSession(page, true)

    const cases = [
      {
        path: '/reports',
        heading: 'Sales Reports',
        desktopPadTop: '12px',
        desktopPadLeft: '16px',
      },
      {
        path: '/dashboard',
        heading: 'Dashboard',
        desktopPadTop: '14px',
        desktopPadLeft: '24px',
      },
    ]

    for (const { path, heading, desktopPadTop, desktopPadLeft } of cases) {
      await page.goto(path)
      await expect(
        page.getByRole('heading', { name: heading, level: 1 })
      ).toBeVisible()
      await expect(page.locator('tbody tr').nth(1)).toBeVisible()

      const desktopMetrics = await page.evaluate(() => {
        const table = document.querySelector(
          '.table-reflow-container table'
        ) as HTMLElement | null
        const rows = Array.from(table?.querySelectorAll('tbody tr') ?? [])
        const firstRowCells = rows[0]
          ? Array.from(rows[0].querySelectorAll('th, td'))
          : []
        const lastCell = firstRowCells[firstRowCells.length - 1]
        return {
          tableDisplay: table ? getComputedStyle(table).display : '',
          rowBorders: rows.map(
            (row) => getComputedStyle(row).borderBottomWidth
          ),
          cellPaddings: firstRowCells.map((cell) => {
            const style = getComputedStyle(cell)
            return {
              top: style.paddingTop,
              left: style.paddingLeft,
            }
          }),
          lastCellTextAlign: lastCell
            ? getComputedStyle(lastCell).textAlign
            : '',
        }
      })

      expect(desktopMetrics.tableDisplay, `${path} desktop display`).toBe(
        'table'
      )
      expect(desktopMetrics.rowBorders, `${path} desktop row borders`).toEqual([
        '1px',
        '0px',
      ])
      for (const pad of desktopMetrics.cellPaddings) {
        expect(pad.top, `${path} desktop cell paddingTop`).toBe(desktopPadTop)
        expect(pad.left, `${path} desktop cell paddingLeft`).toBe(
          desktopPadLeft
        )
      }
      expect(
        desktopMetrics.lastCellTextAlign,
        `${path} desktop end-cell alignment`
      ).toBe('right')

      // Constrain table wrapper to 360px on 1280x720 desktop viewport
      await page.evaluate(() => {
        const wrapper = document.querySelector(
          '.table-reflow-container'
        ) as HTMLElement | null
        if (wrapper) {
          wrapper.style.width = '360px'
          wrapper.style.maxWidth = '360px'
        }
      })

      const constrainedMetrics = await page.evaluate(() => {
        const wrapper = document.querySelector(
          '.table-reflow-container'
        ) as HTMLElement | null
        const table = wrapper?.querySelector('table') as HTMLElement | null
        const rows = Array.from(table?.querySelectorAll('tbody tr') ?? [])
        const rowStyles = rows.map((row) => {
          const style = getComputedStyle(row)
          return {
            borderTop: style.borderTopWidth,
            borderRight: style.borderRightWidth,
            borderBottom: style.borderBottomWidth,
            borderLeft: style.borderLeftWidth,
            paddingTop: style.paddingTop,
            paddingLeft: style.paddingLeft,
          }
        })
        const firstRowCells = rows[0]
          ? Array.from(rows[0].querySelectorAll('th, td'))
          : []
        const cellPaddings = firstRowCells.map((cell) => {
          const style = getComputedStyle(cell)
          return {
            top: style.paddingTop,
            right: style.paddingRight,
            bottom: style.paddingBottom,
            left: style.paddingLeft,
          }
        })
        const lastCell = firstRowCells[firstRowCells.length - 1]
        return {
          tableDisplay: table ? getComputedStyle(table).display : '',
          rowStyles,
          cellPaddings,
          lastCellTextAlign: lastCell
            ? getComputedStyle(lastCell).textAlign
            : '',
        }
      })

      expect(
        constrainedMetrics.tableDisplay,
        `${path} constrained display`
      ).toBe('block')
      expect(constrainedMetrics.rowStyles.length).toBe(2)
      for (const rowStyle of constrainedMetrics.rowStyles) {
        expect(rowStyle.borderTop).toBe('1px')
        expect(rowStyle.borderRight).toBe('1px')
        expect(rowStyle.borderBottom).toBe('1px')
        expect(rowStyle.borderLeft).toBe('1px')
        expect(rowStyle.paddingTop).toBe('12px')
        expect(rowStyle.paddingLeft).toBe('12px')
      }
      for (const pad of constrainedMetrics.cellPaddings) {
        expect(pad).toEqual({
          top: '0px',
          right: '0px',
          bottom: '0px',
          left: '0px',
        })
      }
      expect(
        constrainedMetrics.lastCellTextAlign,
        `${path} constrained end-cell alignment`
      ).toBe('left')
    }
  })
})

test.describe('Transition band table reflow at 660x720 viewport (640px-689px)', () => {
  test.use({ viewport: { width: 660, height: 720 } })

  test('/reports and /dashboard keep full stacked card borders, single card padding, and left-aligned cells at 660px', async ({
    page,
  }) => {
    await mockAllApis(page)
    await setAuthSession(page, true)

    const routes = [
      { path: '/reports', heading: 'Sales Reports' },
      { path: '/dashboard', heading: 'Dashboard' },
    ]

    for (const { path, heading } of routes) {
      await page.goto(path)
      await expect(
        page.getByRole('heading', { name: heading, level: 1 })
      ).toBeVisible()
      await expect(page.locator('tbody tr').nth(1)).toBeVisible()

      const metrics = await page.evaluate(() => {
        const wrapper = document.querySelector(
          '.table-reflow-container'
        ) as HTMLElement | null
        const table = wrapper?.querySelector('table') as HTMLElement | null
        const rows = Array.from(table?.querySelectorAll('tbody tr') ?? [])
        const rowStyles = rows.map((row) => {
          const style = getComputedStyle(row)
          return {
            borderTop: style.borderTopWidth,
            borderRight: style.borderRightWidth,
            borderBottom: style.borderBottomWidth,
            borderLeft: style.borderLeftWidth,
            paddingTop: style.paddingTop,
            paddingLeft: style.paddingLeft,
          }
        })
        const allCells = rows.flatMap((row) =>
          Array.from(row.querySelectorAll('th, td'))
        )
        const cellPaddings = allCells.map((cell) => {
          const style = getComputedStyle(cell)
          return {
            top: style.paddingTop,
            right: style.paddingRight,
            bottom: style.paddingBottom,
            left: style.paddingLeft,
          }
        })
        const lastCells = rows.map((row) => {
          const cells = Array.from(row.querySelectorAll('th, td'))
          const last = cells[cells.length - 1]
          return last ? getComputedStyle(last).textAlign : ''
        })
        return {
          docScrollWidth: document.documentElement.scrollWidth,
          containerWidth: wrapper
            ? Math.round(wrapper.getBoundingClientRect().width)
            : 0,
          tableDisplay: table ? getComputedStyle(table).display : '',
          rowStyles,
          cellPaddings,
          lastCells,
        }
      })

      expect(
        metrics.docScrollWidth,
        `${path} 660px overflow`
      ).toBeLessThanOrEqual(660)
      expect(
        metrics.containerWidth,
        `${path} container width < 640`
      ).toBeLessThan(640)
      expect(metrics.tableDisplay, `${path} 660px table display`).toBe('block')
      expect(metrics.rowStyles.length).toBe(2)
      for (const rowStyle of metrics.rowStyles) {
        expect(rowStyle.borderTop).toBe('1px')
        expect(rowStyle.borderRight).toBe('1px')
        expect(rowStyle.borderBottom).toBe('1px')
        expect(rowStyle.borderLeft).toBe('1px')
        expect(rowStyle.paddingTop).toBe('12px')
        expect(rowStyle.paddingLeft).toBe('12px')
      }
      for (const pad of metrics.cellPaddings) {
        expect(pad).toEqual({
          top: '0px',
          right: '0px',
          bottom: '0px',
          left: '0px',
        })
      }
      for (const align of metrics.lastCells) {
        expect(align, `${path} 660px end-cell alignment`).toBe('left')
      }
    }
  })
})
