import { describe, it } from 'node:test'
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
