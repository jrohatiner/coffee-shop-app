import React, { createContext, useContext } from 'react'
import { twMerge } from 'tailwind-merge'

type TableContextValue = {
  stackOnMobile: boolean
}

const TableContext = createContext<TableContextValue>({ stackOnMobile: false })
const TableSectionContext = createContext<{ inHeader: boolean }>({
  inHeader: false,
})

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
  const tableEl = (
    <table
      role={role ?? (stackOnMobile ? 'table' : undefined)}
      className={twMerge(
        'w-full',
        !stackOnMobile && 'border',
        stackOnMobile && 'table-reflow-table',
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
  )

  return (
    <TableContext.Provider value={{ stackOnMobile }}>
      {stackOnMobile ? (
        <div className="w-full min-w-0 table-reflow-container">{tableEl}</div>
      ) : (
        tableEl
      )}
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
    <TableSectionContext.Provider value={{ inHeader: true }}>
      <thead
        role={role ?? (stackOnMobile ? 'rowgroup' : undefined)}
        className={twMerge(stackOnMobile && 'table-reflow-head', className)}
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
    <TableSectionContext.Provider value={{ inHeader: false }}>
      <tbody
        role={role ?? (stackOnMobile ? 'rowgroup' : undefined)}
        className={twMerge(stackOnMobile && 'table-reflow-body', className)}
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
        stackOnMobile && !inHeader && 'table-reflow-row',
        stackOnMobile && inHeader && 'table-reflow-head-row',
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
      className={twMerge(stackOnMobile && 'table-reflow-head-cell', className)}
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
        stackOnMobile && 'table-reflow-cell',
        stackOnMobile && mobileLabel && 'table-reflow-cell-labeled',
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
        stackOnMobile && 'table-reflow-cell',
        stackOnMobile && mobileLabel && 'table-reflow-cell-labeled',
        className
      )}
      {...props}
    >
      {children}
    </td>
  )
}

export default Table
