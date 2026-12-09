import assert from 'node:assert/strict'
import React from 'react'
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
