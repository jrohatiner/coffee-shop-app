import React from 'react'
import { twMerge } from 'tailwind-merge'

export type InputProps = React.InputHTMLAttributes<HTMLInputElement> & {
  label?: React.ReactNode
  hideLabel?: boolean
  labelId?: string
  labelClassName?: string
  wrapperClassName?: string
  helperText?: React.ReactNode
  error?: string
  errorId?: string
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  (
    {
      id,
      label,
      hideLabel = false,
      labelId: providedLabelId,
      labelClassName = '',
      wrapperClassName = '',
      helperText,
      error,
      errorId,
      className = '',
      'aria-invalid': ariaInvalid,
      'aria-describedby': ariaDescribedBy,
      ...props
    },
    ref
  ) => {
    const generatedId = React.useId()
    const inputId = id ?? generatedId
    const computedLabelId = providedLabelId ?? `${inputId}-label`
    const helperId = helperText ? `${inputId}-helper` : undefined
    const resolvedErrorId = error ? (errorId ?? `${inputId}-error`) : undefined
    const hasError =
      Boolean(error) || ariaInvalid === true || ariaInvalid === 'true'
    const resolvedAriaInvalid = error
      ? 'true'
      : ariaInvalid === true
        ? 'true'
        : ariaInvalid === false
          ? 'false'
          : ariaInvalid
    const describedBy =
      [ariaDescribedBy, helperId, resolvedErrorId].filter(Boolean).join(' ') ||
      undefined

    const inputElement = (
      <input
        ref={ref}
        id={inputId}
        aria-invalid={resolvedAriaInvalid}
        aria-describedby={describedBy}
        className={twMerge(
          'border border-control rounded px-3 py-2 w-full max-w-full min-w-0 bg-surface-card text-ink-primary placeholder:text-ink-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
          hasError &&
            'border-danger-border focus-visible:outline-danger-border',
          className
        )}
        {...props}
      />
    )

    if (!label && !helperText && !error) {
      return inputElement
    }

    return (
      <div
        className={
          wrapperClassName
            ? twMerge('min-w-0', wrapperClassName)
            : hideLabel
              ? 'min-w-0'
              : 'min-w-0 flex flex-col gap-1'
        }
      >
        {label && (
          <label
            id={computedLabelId}
            htmlFor={inputId}
            className={twMerge(
              hideLabel
                ? 'sr-only'
                : 'block text-sm font-medium text-ink-secondary',
              labelClassName
            )}
          >
            {label}
          </label>
        )}
        {inputElement}
        {helperText && (
          <p
            id={helperId}
            className={twMerge('text-sm text-ink-subtle', hideLabel && 'mt-1')}
          >
            {helperText}
          </p>
        )}
        {error && (
          <p
            id={resolvedErrorId}
            className={twMerge(
              'flex items-start gap-1.5 text-sm font-medium text-danger-ink-strong',
              hideLabel && 'mt-1'
            )}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 20 20"
              fill="currentColor"
              className="mt-0.5 h-4 w-4 shrink-0 text-danger-ink-strong"
            >
              <path
                fillRule="evenodd"
                d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-8-5a.75.75 0 01.75.75v4.5a.75.75 0 01-1.5 0v-4.5A.75.75 0 0110 5zm0 10a1 1 0 100-2 1 1 0 000 2z"
                clipRule="evenodd"
              />
            </svg>
            <span>{error}</span>
          </p>
        )}
      </div>
    )
  }
)
Input.displayName = 'Input'

export default Input
