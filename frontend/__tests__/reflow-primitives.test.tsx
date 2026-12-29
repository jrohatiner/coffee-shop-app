import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import React, { memo } from 'react'
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableRowHeader,
  TableCell,
} from '../components/ui/Table'
import PaginationControls, {
  PaginationControls as NamedPaginationControls,
} from '../components/ui/PaginationControls'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../components/ui/Tabs'
import { ToasterView } from '../components/ui/toaster'
import { render, fireClick } from './test-dom'

describe('Reflow UI primitives', () => {
  it('Table stabilizes context values on unchanged stackOnMobile and updates cells when stackOnMobile toggles', () => {
    let memoRowRenders = 0
    let contextRowRenders = 0
    let contextCellRenders = 0

    const SpyRow = ({ children }: { children: React.ReactNode }) => {
      contextRowRenders += 1
      return TableRow({ children })
    }

    const SpyCell = ({
      mobileLabel,
      children,
    }: {
      mobileLabel: string
      children: React.ReactNode
    }) => {
      contextCellRenders += 1
      return TableCell({ mobileLabel, children })
    }

    const MemoizedBodyRow = memo(function MemoizedBodyRow({
      id,
      status,
    }: {
      id: string
      status: string
    }) {
      memoRowRenders += 1
      return (
        <SpyRow>
          <TableRowHeader mobileLabel="ID">{id}</TableRowHeader>
          <SpyCell mobileLabel="Status">{status}</SpyCell>
        </SpyRow>
      )
    })

    const renderTable = (stackOnMobile: boolean, className: string) => (
      <Table
        caption="Orders"
        hideCaption
        stackOnMobile={stackOnMobile}
        className={className}
      >
        <TableHeader>
          <TableRow>
            <TableHead>ID</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <MemoizedBodyRow id="101" status="pending" />
        </TableBody>
      </Table>
    )

    const { container, rerender, unmount } = render(renderTable(true, 'v1'))
    try {
      assert.equal(memoRowRenders, 1)
      assert.equal(contextRowRenders, 1)
      assert.equal(contextCellRenders, 1)

      // Re-render Table with unchanged stackOnMobile=true
      rerender(renderTable(true, 'v2'))
      assert.equal(memoRowRenders, 1)
      assert.equal(contextRowRenders, 1)
      assert.equal(contextCellRenders, 1)

      // Toggle stackOnMobile dynamically to false: context updates and mobile classes/ARIA roles clear
      rerender(renderTable(false, 'v2'))
      assert.equal(contextRowRenders, 2)
      assert.equal(contextCellRenders, 2)
      const standardTable = container.querySelector('table')
      const standardTd = container.querySelector('td')
      assert.ok(standardTable)
      assert.ok(standardTd)
      assert.equal(standardTable.getAttribute('role'), null)
      assert.equal(standardTd.getAttribute('role'), null)
      assert.ok(!standardTd.className.includes('table-reflow-cell-labeled'))

      // Toggle stackOnMobile dynamically back to true: mobile classes/ARIA roles restored
      rerender(renderTable(true, 'v2'))
      assert.equal(contextRowRenders, 3)
      assert.equal(contextCellRenders, 3)
      const reflowTable = container.querySelector('table')
      const reflowTd = container.querySelector('td')
      assert.ok(reflowTable)
      assert.ok(reflowTd)
      assert.equal(reflowTable.getAttribute('role'), 'table')
      assert.equal(reflowTd.getAttribute('role'), 'cell')
      assert.ok(reflowTd.className.includes('table-reflow-cell-labeled'))
    } finally {
      unmount()
    }
  })

  it('Table stackOnMobile wraps in container-query wrapper and exposes explicit ARIA roles, reflow classes, and data-label attributes', () => {
    const { container } = render(
      <Table caption="Orders" hideCaption stackOnMobile>
        <TableHeader>
          <TableRow>
            <TableHead>ID</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableRowHeader mobileLabel="ID">101</TableRowHeader>
            <TableCell mobileLabel="Status">pending</TableCell>
          </TableRow>
        </TableBody>
      </Table>
    )

    const wrapper = container.querySelector('div.table-reflow-container')
    assert.ok(wrapper)
    assert.ok(wrapper.className.includes('w-full'))
    assert.ok(wrapper.className.includes('min-w-0'))

    const table = wrapper.querySelector('table')
    assert.ok(table)
    assert.equal(table.getAttribute('role'), 'table')
    assert.ok(table.className.includes('table-reflow-table'))
    assert.ok(!table.className.includes('sm:'))

    const thead = container.querySelector('thead')
    assert.ok(thead)
    assert.equal(thead.getAttribute('role'), 'rowgroup')
    assert.ok(thead.className.includes('table-reflow-head'))
    assert.ok(!thead.className.includes('sm:'))

    const tbody = container.querySelector('tbody')
    assert.ok(tbody)
    assert.equal(tbody.getAttribute('role'), 'rowgroup')
    assert.ok(tbody.className.includes('table-reflow-body'))
    assert.ok(!tbody.className.includes('sm:'))

    const rows = container.querySelectorAll('tr')
    assert.equal(rows.length, 2)
    assert.equal(rows[0].getAttribute('role'), 'row')
    assert.ok(rows[0].className.includes('table-reflow-head-row'))
    assert.equal(rows[1].getAttribute('role'), 'row')
    assert.ok(rows[1].className.includes('table-reflow-row'))
    assert.ok(!rows[1].className.includes('sm:'))

    const colHeaders = thead.querySelectorAll('th')
    assert.equal(colHeaders.length, 2)
    assert.equal(colHeaders[0].getAttribute('role'), 'columnheader')
    assert.ok(colHeaders[0].className.includes('table-reflow-head-cell'))

    const rowHeader = tbody.querySelector('th')
    assert.ok(rowHeader)
    assert.equal(rowHeader.getAttribute('role'), 'rowheader')
    assert.equal(rowHeader.getAttribute('data-label'), 'ID')
    assert.ok(rowHeader.className.includes('table-reflow-cell'))
    assert.ok(rowHeader.className.includes('table-reflow-cell-labeled'))
    assert.ok(!rowHeader.className.includes('sm:'))

    const cell = tbody.querySelector('td')
    assert.ok(cell)
    assert.equal(cell.getAttribute('role'), 'cell')
    assert.equal(cell.getAttribute('data-label'), 'Status')
    assert.ok(cell.className.includes('table-reflow-cell'))
    assert.ok(cell.className.includes('table-reflow-cell-labeled'))
    assert.ok(!cell.className.includes('sm:'))
  })

  it('TableRowHeader and TableCell map align="right" to table-reflow-cell-end when stacked and text-right when unstacked, switching cleanly on toggle', () => {
    const renderAlignedTable = (stackOnMobile: boolean) => (
      <Table caption="Summary" hideCaption stackOnMobile={stackOnMobile}>
        <TableHeader>
          <TableRow>
            <TableHead>Metric</TableHead>
            <TableHead className="text-right">Value</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableRowHeader mobileLabel="Metric" align="right">
              Sales
            </TableRowHeader>
            <TableCell mobileLabel="Value" align="right">
              $42.00
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
    )

    const { container, rerender, unmount } = render(renderAlignedTable(true))
    try {
      const stackedBody = container.querySelector('tbody')
      assert.ok(stackedBody)
      const stackedHeader = stackedBody.querySelector('th')
      const stackedCell = stackedBody.querySelector('td')
      assert.ok(stackedHeader)
      assert.ok(stackedCell)
      assert.ok(stackedHeader.className.includes('table-reflow-cell-end'))
      assert.ok(!stackedHeader.className.includes('text-right'))
      assert.ok(!stackedHeader.className.includes('text-left'))
      assert.equal(stackedHeader.getAttribute('align'), null)
      assert.ok(stackedCell.className.includes('table-reflow-cell-end'))
      assert.ok(!stackedCell.className.includes('text-right'))
      assert.equal(stackedCell.getAttribute('align'), null)

      rerender(renderAlignedTable(false))
      const standardBody = container.querySelector('tbody')
      assert.ok(standardBody)
      const standardHeader = standardBody.querySelector('th')
      const standardCell = standardBody.querySelector('td')
      assert.ok(standardHeader)
      assert.ok(standardCell)
      assert.ok(standardHeader.className.includes('text-right'))
      assert.ok(!standardHeader.className.includes('table-reflow-cell-end'))
      assert.ok(!standardHeader.className.includes('text-left'))
      assert.ok(standardCell.className.includes('text-right'))
      assert.ok(!standardCell.className.includes('table-reflow-cell-end'))

      rerender(renderAlignedTable(true))
      const restoredBody = container.querySelector('tbody')
      assert.ok(restoredBody)
      const restoredHeader = restoredBody.querySelector('th')
      const restoredCell = restoredBody.querySelector('td')
      assert.ok(restoredHeader)
      assert.ok(restoredCell)
      assert.ok(restoredHeader.className.includes('table-reflow-cell-end'))
      assert.ok(!restoredHeader.className.includes('text-right'))
      assert.ok(restoredCell.className.includes('table-reflow-cell-end'))
      assert.ok(!restoredCell.className.includes('text-right'))
    } finally {
      unmount()
    }
  })

  it('reports.tsx and dashboard.tsx stackOnMobile tables omit viewport sm: and divide-y classes', () => {
    for (const pageFile of ['reports.tsx', 'dashboard.tsx']) {
      const source = fs.readFileSync(
        path.resolve(__dirname, '..', 'pages', pageFile),
        'utf8'
      )
      const tableMatch = source.match(/<Table[\s\S]*?<\/Table>/)
      assert.ok(tableMatch, `Expected <Table> block in ${pageFile}`)
      const tableMarkup = tableMatch[0]
      assert.ok(
        tableMarkup.includes('stackOnMobile'),
        `Expected stackOnMobile in ${pageFile}`
      )
      assert.ok(
        !/\bsm:/.test(tableMarkup),
        `Expected no sm: classes inside <Table> in ${pageFile}`
      )
      assert.ok(
        !/\bdivide-y\b/.test(tableMarkup),
        `Expected no divide-y class inside <Table> in ${pageFile}`
      )
    }
  })

  it('Table without stackOnMobile omits container-query wrapper and preserves standard table DOM', () => {
    const { container } = render(
      <Table caption="Standard">
        <TableHeader>
          <TableRow>
            <TableHead>ID</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell>101</TableCell>
          </TableRow>
        </TableBody>
      </Table>
    )

    assert.equal(container.querySelector('.table-reflow-container'), null)
    const table = container.querySelector('table')
    assert.ok(table)
    assert.ok(table.className.includes('border'))
    assert.ok(!table.className.includes('table-reflow-table'))
  })

  it('PaginationControls wraps cleanly and wires Previous/Next handlers and status role', () => {
    let prevCalls = 0
    let nextCalls = 0
    const { container } = render(
      <PaginationControls
        page={2}
        itemCount={1}
        singularLabel="order"
        pluralLabel="orders"
        hasMore
        announceStatus
        onPrevPage={() => {
          prevCalls += 1
        }}
        onNextPage={() => {
          nextCalls += 1
        }}
      />
    )

    const wrapper = container.querySelector('div')
    assert.ok(wrapper)
    assert.ok(wrapper.className.includes('flex-wrap'))

    const status = container.querySelector('[role="status"]')
    assert.ok(status)
    assert.equal(status.textContent, 'Page 2 · Showing 1 order')

    const buttons = container.querySelectorAll('button')
    assert.equal(buttons.length, 2)
    fireClick(buttons[0])
    fireClick(buttons[1])
    assert.equal(prevCalls, 1)
    assert.equal(nextCalls, 1)
  })

  it('PaginationControls is wrapped in React.memo and preserves named and default exports', () => {
    assert.equal(NamedPaginationControls, PaginationControls)
    assert.equal(
      (PaginationControls as unknown as { $$typeof?: symbol }).$$typeof,
      Symbol.for('react.memo')
    )
  })

  it('TabsList includes flex-wrap and ToasterView clamps horizontal bounds with inset-x-4', () => {
    const { container: tabsContainer } = render(
      <Tabs value="daily">
        <TabsList>
          <TabsTrigger value="daily">Daily</TabsTrigger>
          <TabsTrigger value="weekly">Weekly</TabsTrigger>
        </TabsList>
        <TabsContent value="daily">Panel</TabsContent>
      </Tabs>
    )
    const tablist = tabsContainer.querySelector('[role="tablist"]')
    assert.ok(tablist)
    assert.ok(tablist.className.includes('flex-wrap'))

    const { container: toastContainer } = render(
      <ToasterView
        toasts={[]}
        onDismiss={() => {}}
        onPause={() => {}}
        onResume={() => {}}
      />
    )
    const section = toastContainer.querySelector(
      'section[aria-label="Notifications"]'
    )
    assert.ok(section)
    assert.ok(section.className.includes('inset-x-4'))
    assert.ok(section.className.includes('sm:left-auto'))
    assert.ok(section.className.includes('sm:right-4'))
  })
})
