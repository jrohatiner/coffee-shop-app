import React from 'react'
import { twMerge } from 'tailwind-merge'

export type ButtonVariant = 'primary' | 'secondary' | 'destructive'

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'border-accent-solid bg-accent-solid text-ink-inverse hover:bg-accent-solid-hover focus-visible:outline-focus-ring-strong',
  secondary:
    'border-control bg-surface-card text-ink-primary hover:bg-surface-hover focus-visible:outline-focus-ring',
  destructive:
    'border-danger-border bg-danger-surface text-danger-ink hover:bg-danger-surface-hover focus-visible:outline-danger-ink-strong',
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
    const internalRef = React.useRef<HTMLButtonElement | null>(null)
    const prevLoadingRef = React.useRef(isLoading)
    const wasFocusedBeforeLoadingRef = React.useRef(false)

    if (
      !prevLoadingRef.current &&
      isLoading &&
      typeof document !== 'undefined'
    ) {
      wasFocusedBeforeLoadingRef.current =
        internalRef.current !== null &&
        document.activeElement === internalRef.current
    }

    React.useEffect(() => {
      const wasLoading = prevLoadingRef.current
      prevLoadingRef.current = isLoading
      if (
        wasLoading &&
        !isLoading &&
        wasFocusedBeforeLoadingRef.current &&
        !disabled &&
        typeof document !== 'undefined'
      ) {
        wasFocusedBeforeLoadingRef.current = false
        const active = document.activeElement
        if (
          !active ||
          active === document.body ||
          active === document.documentElement
        ) {
          internalRef.current?.focus()
        }
      }
    }, [isLoading, disabled])

    const setRefs = React.useCallback(
      (node: HTMLButtonElement | null) => {
        internalRef.current = node
        if (typeof ref === 'function') {
          ref(node)
        } else if (ref) {
          ;(ref as React.MutableRefObject<HTMLButtonElement | null>).current =
            node
        }
      },
      [ref]
    )

    return (
      <button
        ref={setRefs}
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
