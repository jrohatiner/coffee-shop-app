import React, { useEffect, useRef } from 'react'
import {
  FocusHandoffTarget,
  resolveFocusableDestination,
} from '../../hooks/useFocusHandoff'

export type DialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  children: React.ReactNode
  closeOnEscape?: boolean
  closeOnBackdropClick?: boolean
  fallbackFocusTarget?: FocusHandoffTarget
  'aria-labelledby'?: string
  'aria-label'?: string
  'aria-describedby'?: string
}

export const Dialog = ({
  open,
  onOpenChange,
  children,
  closeOnEscape = true,
  closeOnBackdropClick = true,
  fallbackFocusTarget,
  'aria-labelledby': ariaLabelledBy,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
}: DialogProps) => {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const isProgrammaticCloseRef = useRef(false)
  const pendingCloseFromCancelRef = useRef(false)
  const fallbackFocusTargetRef = useRef<FocusHandoffTarget | undefined>(
    fallbackFocusTarget
  )
  fallbackFocusTargetRef.current = fallbackFocusTarget

  useEffect(() => {
    if (!open) return
    const dialog = dialogRef.current
    if (!dialog) return

    const doc = dialog.ownerDocument ?? document
    const previousActiveElement = doc.activeElement
    pendingCloseFromCancelRef.current = false

    if (!dialog.open && typeof dialog.showModal === 'function') {
      dialog.showModal()
    }

    return () => {
      if (dialog.open && typeof dialog.close === 'function') {
        isProgrammaticCloseRef.current = true
        dialog.close()
        isProgrammaticCloseRef.current = false
      }
      if (
        previousActiveElement instanceof HTMLElement &&
        previousActiveElement.isConnected
      ) {
        previousActiveElement.focus()
        return
      }

      const fallbackTarget = fallbackFocusTargetRef.current
      if (!fallbackTarget) return

      const active = doc.activeElement
      const hasExternalConnectedFocus =
        active instanceof HTMLElement &&
        active !== doc.body &&
        active !== doc.documentElement &&
        active.isConnected &&
        !dialog.contains(active)

      if (hasExternalConnectedFocus) return

      const fallbackEl = resolveFocusableDestination(fallbackTarget, doc)
      if (fallbackEl) {
        fallbackEl.focus()
      }
    }
  }, [open])

  if (!open) return null

  const handleCancel = (
    event: React.SyntheticEvent<HTMLDialogElement, Event>
  ) => {
    event.preventDefault()
    if (!closeOnEscape) {
      return
    }
    if (!event.defaultPrevented) {
      pendingCloseFromCancelRef.current = true
    }
    onOpenChange(false)
  }

  const handleClose = () => {
    if (pendingCloseFromCancelRef.current) {
      pendingCloseFromCancelRef.current = false
      return
    }
    if (!open || isProgrammaticCloseRef.current || dialogRef.current?.open) {
      return
    }
    onOpenChange(false)
  }

  const handleClick = (event: React.MouseEvent<HTMLDialogElement>) => {
    if (closeOnBackdropClick && event.target === event.currentTarget) {
      onOpenChange(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-modal="true"
      aria-labelledby={ariaLabelledBy}
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      className="p-0 rounded shadow bg-transparent backdrop:bg-surface-backdrop w-[calc(100vw-2rem)] max-w-md"
      onCancel={handleCancel}
      onClose={handleClose}
      onClick={handleClick}
    >
      <div className="bg-surface-card rounded shadow p-4 w-full max-w-md">
        {children}
      </div>
    </dialog>
  )
}

export default Dialog
