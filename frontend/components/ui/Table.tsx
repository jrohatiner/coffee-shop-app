import React, { createContext, useContext, useMemo } from 'react'
import { twMerge } from 'tailwind-merge'

type TableContextValue = {
  stackOnMobile: boolean
}

type TableSectionContextValue = {
  inHeader: boolean
}

const HEADER_SECTION_CONTEXT_VALUE: TableSectionContextValue = {
  inHeader: true,
}
const BODY_SECTION_CONTEXT_VALUE: TableSectionContextValue = {
  inHeader: false,
}

const TableContext = createContext<TableContextValue>({ stackOnMobile: false })
const TableSectionContext = createContext<TableSectionContextValue>(
  BODY_SECTION_CONTEXT_VALUE
)

export type TableProps = React.TableHTMLAttributes<HTMLTableElement> & {
  caption?: React.ReactNode
  hideCaption?: boolean
  stackOnMobile?: boolean
}

export const Table = ({
  children,
  caption,
  hideCaption = false,
  stackOnMobile = false,
  className = '',
  role,
  ...props
}: TableProps) => {
  const tableContextValue = useMemo(() => ({ stackOnMobile }), [stackOnMobile])

  return (
    <TableContext.Provider value={tableContextValue}>
      <table
        role={role ?? (stackOnMobile ? 'table' : undefined)}
        className={twMerge(
          'w-full border',
          stackOnMobile && 'block min-w-0 border-0 sm:table sm:border',
          className
        )}
        {...props}
      >
        {caption ? (
          <caption
            className={hideCaption ? 'sr-only' : 'p-2 text-left font-semibold'}
          >
            {caption}
          </caption>
        ) : null}
        {children}
      </table>
    </TableContext.Provider>
  )
}

export const TableHeader = ({
  children,
  className = '',
  role,
  ...props
}: React.HTMLAttributes<HTMLTableSectionElement>) => {
  const { stackOnMobile } = useContext(TableContext)
  return (
    <TableSectionContext.Provider value={HEADER_SECTION_CONTEXT_VALUE}>
      <thead
        role={role ?? (stackOnMobile ? 'rowgroup' : undefined)}
        className={twMerge(
          stackOnMobile && 'sr-only sm:not-sr-only sm:table-header-group',
          className
        )}
        {...props}
      >
        {children}
      </thead>
    </TableSectionContext.Provider>
  )
}

export const TableBody = ({
  children,
  className = '',
  role,
  ...props
}: React.HTMLAttributes<HTMLTableSectionElement>) => {
  const { stackOnMobile } = useContext(TableContext)
  return (
    <TableSectionContext.Provider value={BODY_SECTION_CONTEXT_VALUE}>
      <tbody
        role={role ?? (stackOnMobile ? 'rowgroup' : undefined)}
        className={twMerge(
          stackOnMobile && 'block space-y-3 sm:table-row-group sm:space-y-0',
          className
        )}
        {...props}
      >
        {children}
      </tbody>
    </TableSectionContext.Provider>
  )
}

export const TableRow = ({
  children,
  className = '',
  role,
  ...props
}: React.HTMLAttributes<HTMLTableRowElement>) => {
  const { stackOnMobile } = useContext(TableContext)
  const { inHeader } = useContext(TableSectionContext)
  return (
    <tr
      role={role ?? (stackOnMobile ? 'row' : undefined)}
      className={twMerge(
        stackOnMobile &&
          !inHeader &&
          'block rounded border bg-surface-card p-3 space-y-2 sm:table-row sm:rounded-none sm:border-0 sm:bg-transparent sm:p-0 sm:space-y-0',
        stackOnMobile && inHeader && 'sm:table-row',
        className
      )}
      {...props}
    >
      {children}
    </tr>
  )
}

export const TableHead = ({
  children,
  scope = 'col',
  className = '',
  role,
  ...props
}: React.ThHTMLAttributes<HTMLTableCellElement>) => {
  const { stackOnMobile } = useContext(TableContext)
  return (
    <th
      scope={scope}
      role={role ?? (stackOnMobile ? 'columnheader' : undefined)}
      className={twMerge(stackOnMobile && 'sm:table-cell', className)}
      {...props}
    >
      {children}
    </th>
  )
}

export type TableRowHeaderProps =
  React.ThHTMLAttributes<HTMLTableCellElement> & {
    mobileLabel?: string
  }

export const TableRowHeader = ({
  children,
  scope = 'row',
  mobileLabel,
  className = '',
  role,
  ...props
}: TableRowHeaderProps) => {
  const { stackOnMobile } = useContext(TableContext)
  return (
    <th
      scope={scope}
      role={role ?? (stackOnMobile ? 'rowheader' : undefined)}
      data-label={mobileLabel}
      className={twMerge(
        'text-left font-normal',
        stackOnMobile &&
          'flex flex-col gap-1 min-w-0 break-words sm:table-cell',
        stackOnMobile &&
          mobileLabel &&
          'before:content-[attr(data-label)] before:text-xs before:font-semibold before:uppercase before:tracking-wide before:text-gray-600 sm:before:content-none',
        className
      )}
      {...props}
    >
      {children}
    </th>
  )
}

export type TableCellProps = React.TdHTMLAttributes<HTMLTableCellElement> & {
  mobileLabel?: string
}

export const TableCell = ({
  children,
  mobileLabel,
  className = '',
  role,
  ...props
}: TableCellProps) => {
  const { stackOnMobile } = useContext(TableContext)
  return (
    <td
      role={role ?? (stackOnMobile ? 'cell' : undefined)}
      data-label={mobileLabel}
      className={twMerge(
        stackOnMobile &&
          'flex flex-col gap-1 min-w-0 break-words sm:table-cell',
        stackOnMobile &&
          mobileLabel &&
          'before:content-[attr(data-label)] before:text-xs before:font-semibold before:uppercase before:tracking-wide before:text-gray-600 sm:before:content-none',
        className
      )}
      {...props}
    >
      {children}
    </td>
  )
}

export default Table
