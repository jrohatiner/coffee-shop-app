import React from 'react'
import { twMerge } from 'tailwind-merge'

export type ButtonVariant = 'primary' | 'secondary' | 'destructive'

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'border-blue-700 bg-blue-700 text-white hover:bg-blue-800 focus-visible:outline-blue-700',
  secondary:
    'border-control bg-white text-gray-900 hover:bg-gray-100 focus-visible:outline-blue-600',
  destructive:
    'border-red-700 bg-red-50 text-red-900 hover:bg-red-100 focus-visible:outline-red-800',
}

export type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  className?: string
  contextLabel?: string
  variant?: ButtonVariant
  isLoading?: boolean
  loadingText?: React.ReactNode
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      children,
      className,
      contextLabel,
      variant = 'secondary',
      isLoading = false,
      loadingText,
      disabled,
      'aria-busy': ariaBusy,
      ...props
    },
    ref
  ) => {
    const trimmedContext = contextLabel?.trim()
    const isDisabled = Boolean(disabled || isLoading)
    const content = isLoading ? (loadingText ?? children) : children
    return (
      <button
        ref={ref}
        data-variant={variant}
        disabled={isDisabled}
        aria-busy={isLoading ? 'true' : ariaBusy}
        className={twMerge(
          'inline-flex items-center justify-center gap-2 px-3 py-2 border rounded font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50 disabled:cursor-not-allowed',
          VARIANT_CLASSES[variant],
          className
        )}
        {...props}
      >
        {isLoading ? (
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            className="h-4 w-4 shrink-0 animate-spin"
          >
            <circle
              className="opacity-25"
              cx="12"
              cy="12"
              r="10"
              stroke="currentColor"
              strokeWidth="4"
            />
            <path
              className="opacity-75"
              fill="currentColor"
              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
            />
          </svg>
        ) : null}
        {content}
        {trimmedContext ? (
          <span className="sr-only">{` ${trimmedContext}`}</span>
        ) : null}
      </button>
    )
  }
)
Button.displayName = 'Button'

export default Button
