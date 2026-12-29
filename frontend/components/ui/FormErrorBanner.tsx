import React from 'react'
import Button from './Button'

export type FormErrorBannerProps = {
  id?: string
  message?: string | null
  className?: string
  children?: React.ReactNode
  onRetry?: () => void
  retryLabel?: string
  isRetrying?: boolean
}

export const FormErrorBanner = ({
  id,
  message,
  className = '',
  children,
  onRetry,
  retryLabel = 'Retry',
  isRetrying = false,
}: FormErrorBannerProps) => {
  const content = children ?? message
  if (!content) return null

  return (
    <div
      id={id}
      role="alert"
      className={`rounded-lg border border-danger-border bg-danger-surface px-4 py-3 text-sm font-medium text-danger-ink ${
        onRetry ? 'flex flex-wrap items-center justify-between gap-3' : ''
      } ${className}`.trim()}
    >
      <div className="min-w-0 flex-1 break-words">{content}</div>
      {onRetry ? (
        <Button
          type="button"
          variant="secondary"
          disabled={isRetrying}
          aria-busy={isRetrying || undefined}
          className="shrink-0 px-3 py-1.5 text-sm"
          onClick={onRetry}
        >
          {isRetrying ? 'Retrying...' : retryLabel}
        </Button>
      ) : null}
    </div>
  )
}

export default FormErrorBanner
