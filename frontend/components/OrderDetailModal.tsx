'use client'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { FocusHandoffTarget, useFocusHandoff } from '../hooks/useFocusHandoff'
import { isCanceledRequest, useLatestRequest } from '../hooks/useLatestRequest'
import api from '../lib/api'
import { formatCurrency, OrderDetail, OrderSummary } from '../lib/orderState'
import { getApiErrorDetail, getApiErrorStatus } from '../types/api'
import Dialog from './ui/Dialog'
import Button from './ui/Button'
import FormErrorBanner from './ui/FormErrorBanner'
import OrderStatusBadge from './ui/OrderStatusBadge'

type OrderDetailModalProps = {
  order: OrderSummary | null | undefined
  onClose: () => void
  onUpdateStatus?: (
    id: number,
    status: 'in_progress' | 'completed'
  ) => Promise<OrderDetail | null | void>
  onCancel?: (id: number) => Promise<void> | void
  fallbackFocusTarget?: FocusHandoffTarget
}

export default function OrderDetailModal({
  order,
  onClose,
  onUpdateStatus,
  onCancel,
  fallbackFocusTarget,
}: OrderDetailModalProps) {
  const titleId = useId()
  const detailRequest = useLatestRequest()
  const { prepareFocusHandoff } = useFocusHandoff()
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)
  const startButtonRef = useRef<HTMLButtonElement | null>(null)
  const completeButtonRef = useRef<HTMLButtonElement | null>(null)
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [pendingAction, setPendingAction] = useState<
    'start' | 'complete' | 'cancel' | null
  >(null)
  const isMutating = pendingAction !== null
  const [state, setState] = useState<{
    orderId: number | null
    detail: OrderDetail | null
    error: string | null
    isLoading: boolean
  }>({
    orderId: null,
    detail: null,
    error: null,
    isLoading: false,
  })

  useEffect(() => {
    if (!order?.id) {
      detailRequest.abort()
      setState({ orderId: null, detail: null, error: null, isLoading: false })
      return
    }

    const { signal, isCurrent, settle } = detailRequest.begin()
    setState((prev) =>
      prev.orderId === order.id
        ? { ...prev, isLoading: true }
        : { orderId: order.id, detail: null, error: null, isLoading: true }
    )

    api
      .get(`/orders/${order.id}`, { signal })
      .then((res) => {
        settle()
        if (!isCurrent()) return
        setState({
          orderId: order.id,
          detail: res.data,
          error: null,
          isLoading: false,
        })
      })
      .catch((err: unknown) => {
        settle()
        if (isCanceledRequest(err) || !isCurrent()) return
        if (getApiErrorStatus(err) === 401) {
          setState((prev) => ({ ...prev, isLoading: false }))
          return
        }
        setState({
          orderId: order.id,
          detail: null,
          error: getApiErrorDetail(err, 'Failed to load order details'),
          isLoading: false,
        })
      })

    return () => {
      detailRequest.abort()
    }
  }, [order?.id, retryCount, detailRequest])

  const handleRetry = useCallback(() => {
    setRetryCount((c) => c + 1)
  }, [])

  if (!order) return null

  const isLoading = state.orderId !== order.id || state.isLoading
  const detail = state.orderId === order.id ? state.detail : null
  const displayStatus = order.status || detail?.status || 'pending'
  const items = detail?.items ?? []
  const computedTotal = items.reduce((sum, it) => {
    const lineSubtotal =
      typeof it.subtotal === 'number' && Number.isFinite(it.subtotal)
        ? it.subtotal
        : (it.product?.price ?? 0) * it.quantity
    return sum + lineSubtotal
  }, 0)
  const displayTotal =
    typeof detail?.total_price === 'number' &&
    Number.isFinite(detail.total_price)
      ? detail.total_price
      : typeof order.total_price === 'number' &&
          Number.isFinite(order.total_price)
        ? order.total_price
        : computedTotal

  const handleTransition = async (nextStatus: 'in_progress' | 'completed') => {
    if (!onUpdateStatus || isMutating) return
    const action = nextStatus === 'in_progress' ? 'start' : 'complete'
    const originRef =
      nextStatus === 'in_progress' ? startButtonRef : completeButtonRef
    const handoff = prepareFocusHandoff(
      originRef,
      nextStatus === 'in_progress'
        ? [completeButtonRef, closeButtonRef]
        : closeButtonRef
    )
    setPendingAction(action)
    try {
      const updated = await onUpdateStatus(order.id, nextStatus)
      if (updated && updated.id === order.id) {
        setState((prev) =>
          prev.orderId === order.id
            ? { ...prev, detail: updated, error: null }
            : prev
        )
      }
    } finally {
      setPendingAction(null)
      handoff.commit()
    }
  }

  const handleCancel = async () => {
    if (!onCancel || isMutating) return
    const handoff = prepareFocusHandoff(cancelButtonRef, closeButtonRef)
    setPendingAction('cancel')
    try {
      await onCancel(order.id)
    } finally {
      setPendingAction(null)
      handoff.commit()
    }
  }

  const contextLabel = `order #${order.id}`

  return (
    <Dialog
      open={Boolean(order)}
      onOpenChange={onClose}
      fallbackFocusTarget={fallbackFocusTarget}
      aria-labelledby={titleId}
    >
      <div className="flex flex-col items-start gap-2 min-w-0 break-words">
        <h2 id={titleId} className="text-lg font-semibold break-words">
          Order #{order.id}
        </h2>
        <div className="inline-flex flex-wrap items-center gap-1.5 break-words">
          Status: <OrderStatusBadge status={displayStatus} />
        </div>
        <div>Items:</div>
        {isLoading && !state.error && (
          <div role="status" className="text-sm text-ink-subtle">
            Loading order details...
          </div>
        )}
        {state.error && (
          <FormErrorBanner
            className="w-full"
            message={state.error}
            onRetry={handleRetry}
            isRetrying={isLoading}
          />
        )}
        {!isLoading && !state.error && (
          <>
            <ul className="flex flex-col gap-1 w-full">
              {items.map((it) => {
                const unitPrice = it.product?.price
                const lineSubtotal =
                  typeof it.subtotal === 'number' &&
                  Number.isFinite(it.subtotal)
                    ? it.subtotal
                    : (unitPrice ?? 0) * it.quantity
                return (
                  <li
                    key={it.id}
                    className="flex flex-wrap items-center justify-between gap-4 text-sm"
                  >
                    <span className="min-w-0 break-words">
                      {it.product?.name ?? 'Item'}
                      {' × '}
                      {it.quantity}{' '}
                      <span className="text-ink-disabled">
                        ({formatCurrency(unitPrice)} each)
                      </span>
                    </span>
                    <span className="font-medium">
                      {formatCurrency(lineSubtotal)}
                    </span>
                  </li>
                )
              })}
              {items.length === 0 && (
                <li className="text-sm text-ink-subtle">No items</li>
              )}
            </ul>
            <div className="flex items-center justify-between w-full border-t pt-2 font-semibold">
              <span>Total</span>
              <span>{formatCurrency(displayTotal)}</span>
            </div>
          </>
        )}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button ref={closeButtonRef} type="button" onClick={onClose}>
            Close
          </Button>
          {displayStatus === 'pending' && onUpdateStatus && (
            <Button
              ref={startButtonRef}
              type="button"
              contextLabel={contextLabel}
              isLoading={pendingAction === 'start'}
              disabled={isMutating && pendingAction !== 'start'}
              className="disabled:opacity-50"
              onClick={() => handleTransition('in_progress')}
            >
              Start
            </Button>
          )}
          {displayStatus === 'in_progress' && onUpdateStatus && (
            <Button
              ref={completeButtonRef}
              type="button"
              contextLabel={contextLabel}
              isLoading={pendingAction === 'complete'}
              disabled={isMutating && pendingAction !== 'complete'}
              className="disabled:opacity-50"
              onClick={() => handleTransition('completed')}
            >
              Complete
            </Button>
          )}
          {(displayStatus === 'pending' || displayStatus === 'in_progress') &&
            onCancel && (
              <Button
                ref={cancelButtonRef}
                type="button"
                variant="destructive"
                contextLabel={contextLabel}
                isLoading={pendingAction === 'cancel'}
                disabled={isMutating && pendingAction !== 'cancel'}
                className="disabled:opacity-50"
                onClick={handleCancel}
              >
                Cancel
              </Button>
            )}
        </div>
      </div>
    </Dialog>
  )
}
