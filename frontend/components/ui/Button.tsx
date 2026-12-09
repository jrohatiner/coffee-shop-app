import React from 'react'
import { twMerge } from 'tailwind-merge'

export type ButtonVariant = 'primary' | 'secondary' | 'destructive'

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'border-blue-700 bg-blue-700 text-white hover:bg-blue-800 focus-visible:outline-blue-700',
  secondary:
    'border-control bg-surface-card text-ink-primary hover:bg-surface-hover focus-visible:outline-blue-600',
  destructive:
    'border-red-700 bg-red-50 text-red-900 hover:bg-red-100 focus-visible:outline-red-800',
}

export type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  className?: string
  contextLabel?: string
  variant?: ButtonVariant
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    { children, className, contextLabel, variant = 'secondary', ...props },
    ref
  ) => {
    const trimmedContext = contextLabel?.trim()
    return (
      <button
        ref={ref}
        data-variant={variant}
        className={twMerge(
          'px-3 py-2 border rounded font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50 disabled:cursor-not-allowed',
          VARIANT_CLASSES[variant],
          className
        )}
        {...props}
      >
        {children}
        {trimmedContext ? (
          <span className="sr-only">{` ${trimmedContext}`}</span>
        ) : null}
      </button>
    )
  }
)
Button.displayName = 'Button'

export default Button
