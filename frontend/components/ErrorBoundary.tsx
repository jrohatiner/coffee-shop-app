'use client'
import React from 'react'
import Button from './ui/Button'

export type ErrorBoundaryProps = {
  children: React.ReactNode
  resetKey?: string
  onReset?: () => void
}

type ErrorBoundaryState = {
  hasError: boolean
  error: Error | null
  prevResetKey?: string
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props)
    this.state = {
      hasError: false,
      error: null,
      prevResetKey: props.resetKey,
    }
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      error,
    }
  }

  static getDerivedStateFromProps(
    props: ErrorBoundaryProps,
    state: ErrorBoundaryState
  ): Partial<ErrorBoundaryState> | null {
    if (props.resetKey !== state.prevResetKey) {
      return {
        hasError: false,
        error: null,
        prevResetKey: props.resetKey,
      }
    }
    return null
  }

  handleRetry = (): void => {
    this.props.onReset?.()
    this.setState({ hasError: false, error: null })
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          className="max-w-xl rounded border border-danger-border bg-danger-surface p-6 text-danger-ink flex flex-col gap-4"
        >
          <h1 className="text-xl font-bold">Something went wrong</h1>
          <p className="text-sm">
            An unexpected error occurred while rendering this view. Please retry
            or select another page from the navigation bar.
          </p>
          <div>
            <Button type="button" onClick={this.handleRetry}>
              Retry
            </Button>
          </div>
        </div>
      )
    }

    return this.props.children
  }
}

export default ErrorBoundary
