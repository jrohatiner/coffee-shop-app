import React, { useEffect, useId, useRef } from 'react'
import Button, { type ButtonVariant } from './Button'
import Dialog from './Dialog'

export type ConfirmDialogProps = {
  open: boolean
  title: string
  description: string
  confirmLabel: string
  cancelLabel?: string
  confirmVariant?: ButtonVariant
  isPending?: boolean
  confirmButtonRef?: React.Ref<HTMLButtonElement>
  onConfirm: () => void | Promise<void>
  onCancel: () => void
}

export const ConfirmDialog = ({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = 'Cancel',
  confirmVariant = 'destructive',
  isPending = false,
  confirmButtonRef,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) => {
  const titleId = useId()
  const descriptionId = useId()
  const cancelButtonRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    cancelButtonRef.current?.focus()
  }, [open])

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !isPending) {
      onCancel()
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={handleOpenChange}
      closeOnEscape={!isPending}
      closeOnBackdropClick={!isPending}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      <div className="space-y-4 max-w-md">
        <div className="space-y-2">
          <h2 id={titleId} className="text-lg font-semibold text-ink-primary">
            {title}
          </h2>
          <p id={descriptionId} className="text-sm text-ink-muted">
            {description}
          </p>
        </div>
        <div className="flex justify-end gap-2">
          <Button
            ref={cancelButtonRef}
            type="button"
            variant="secondary"
            disabled={isPending}
            onClick={onCancel}
          >
            {cancelLabel}
          </Button>
          <Button
            ref={confirmButtonRef}
            type="button"
            variant={confirmVariant}
            disabled={isPending}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

export default ConfirmDialog
