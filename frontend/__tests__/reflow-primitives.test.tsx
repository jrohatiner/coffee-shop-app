import assert from 'node:assert/strict'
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
import PaginationControls from '../components/ui/PaginationControls'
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
      const table = container.querySelector('table')
      const td = container.querySelector('td')
      assert.ok(table)
      assert.ok(td)
      assert.equal(table.getAttribute('role'), null)
      assert.equal(td.getAttribute('role'), null)
      assert.ok(!td.className.includes('before:content-[attr(data-label)]'))

      // Toggle stackOnMobile dynamically back to true: mobile classes/ARIA roles restored
      rerender(renderTable(true, 'v2'))
      assert.equal(contextRowRenders, 3)
      assert.equal(contextCellRenders, 3)
      assert.equal(table.getAttribute('role'), 'table')
      assert.equal(td.getAttribute('role'), 'cell')
      assert.ok(td.className.includes('before:content-[attr(data-label)]'))
    } finally {
      unmount()
    }
  })
  it('Table stackOnMobile exposes explicit ARIA roles, sr-only mobile headers, and data-label attributes', () => {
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

    const table = container.querySelector('table')
    assert.ok(table)
    assert.equal(table.getAttribute('role'), 'table')
    assert.ok(table.className.includes('block'))
    assert.ok(table.className.includes('sm:table'))

    const thead = container.querySelector('thead')
    assert.ok(thead)
    assert.equal(thead.getAttribute('role'), 'rowgroup')
    assert.ok(thead.className.includes('sr-only'))
    assert.ok(thead.className.includes('sm:not-sr-only'))

    const tbody = container.querySelector('tbody')
    assert.ok(tbody)
    assert.equal(tbody.getAttribute('role'), 'rowgroup')

    const rows = container.querySelectorAll('tr')
    assert.equal(rows.length, 2)
    assert.equal(rows[0].getAttribute('role'), 'row')
    assert.equal(rows[1].getAttribute('role'), 'row')
    assert.ok(rows[1].className.includes('block'))
    assert.ok(rows[1].className.includes('sm:table-row'))

    const colHeaders = thead.querySelectorAll('th')
    assert.equal(colHeaders.length, 2)
    assert.equal(colHeaders[0].getAttribute('role'), 'columnheader')

    const rowHeader = tbody.querySelector('th')
    assert.ok(rowHeader)
    assert.equal(rowHeader.getAttribute('role'), 'rowheader')
    assert.equal(rowHeader.getAttribute('data-label'), 'ID')
    assert.ok(rowHeader.className.includes('before:content-[attr(data-label)]'))

    const cell = tbody.querySelector('td')
    assert.ok(cell)
    assert.equal(cell.getAttribute('role'), 'cell')
    assert.equal(cell.getAttribute('data-label'), 'Status')
    assert.ok(cell.className.includes('before:content-[attr(data-label)]'))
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
