import React, { RefObject } from 'react'
import Button from './Button'

export type PaginationControlsProps = {
  page: number
  itemCount: number
  singularLabel: string
  pluralLabel: string
  hasMore: boolean
  onPrevPage: () => void
  onNextPage: () => void
  prevButtonRef?: RefObject<HTMLButtonElement>
  nextButtonRef?: RefObject<HTMLButtonElement>
  announceStatus?: boolean
}

export const PaginationControls = React.memo(function PaginationControls({
  page,
  itemCount,
  singularLabel,
  pluralLabel,
  hasMore,
  onPrevPage,
  onNextPage,
  prevButtonRef,
  nextButtonRef,
  announceStatus = false,
}: PaginationControlsProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
      <div
        role={announceStatus ? 'status' : undefined}
        aria-live={announceStatus ? 'polite' : undefined}
        className="text-sm text-ink-muted min-w-0 break-words"
      >
        Page {page} · Showing {itemCount}{' '}
        {itemCount === 1 ? singularLabel : pluralLabel}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={prevButtonRef}
          disabled={page <= 1}
          className="disabled:opacity-50 disabled:pointer-events-none"
          onClick={onPrevPage}
        >
          Previous
        </Button>
        <Button
          ref={nextButtonRef}
          disabled={!hasMore}
          className="disabled:opacity-50 disabled:pointer-events-none"
          onClick={onNextPage}
        >
          Next
        </Button>
      </div>
    </div>
  )
})

export default PaginationControls
