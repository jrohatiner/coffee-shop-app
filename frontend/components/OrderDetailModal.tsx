'use client'
import { useCallback, useEffect, useId, useState } from 'react'
import api from '../lib/api'
import { OrderDetail, OrderSummary } from '../lib/orderState'
import { getApiErrorDetail, getApiErrorStatus } from '../types/api'
import Dialog from './ui/Dialog'
import Button from './ui/Button'
import FormErrorBanner from './ui/FormErrorBanner'

type OrderDetailModalProps = {
  order: OrderSummary | null | undefined
  onClose: () => void
}

export default function OrderDetailModal({
  order,
  onClose,
}: OrderDetailModalProps) {
  const titleId = useId()
  const [retryCount, setRetryCount] = useState(0)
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
      setState({ orderId: null, detail: null, error: null, isLoading: false })
      return
    }

    let active = true
    setState((prev) =>
      prev.orderId === order.id
        ? { ...prev, isLoading: true }
        : { orderId: order.id, detail: null, error: null, isLoading: true }
    )

    api
      .get(`/orders/${order.id}`)
      .then((res) => {
        if (!active) return
        setState({
          orderId: order.id,
          detail: res.data,
          error: null,
          isLoading: false,
        })
      })
      .catch((err: unknown) => {
        if (!active) return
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
      active = false
    }
  }, [order?.id, retryCount])

  const handleRetry = useCallback(() => {
    setRetryCount((c) => c + 1)
  }, [])

  if (!order) return null

  const isLoading = state.orderId !== order.id || state.isLoading
  const displayStatus =
    order.status === 'cancelled'
      ? 'cancelled'
      : (state.orderId === order.id && state.detail?.status) || order.status

  return (
    <Dialog
      open={Boolean(order)}
      onOpenChange={onClose}
      aria-labelledby={titleId}
    >
      <div className="flex flex-col items-start gap-2 min-w-0 break-words">
        <h2 id={titleId} className="text-lg font-semibold break-words">
          Order #{order.id}
        </h2>
        <div className="break-words">Status: {displayStatus}</div>
        <div>Items:</div>
        {isLoading && !state.error && (
          <div role="status" className="text-sm text-gray-600">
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
          <ul className="list-disc ml-5 space-y-1">
            {state.detail?.items?.map((it) => (
              <li key={it.id} className="break-words">
                {it.product?.name ?? 'Item'} × {it.quantity}
              </li>
            ))}
          </ul>
        )}
        <Button type="button" className="mt-1" onClick={onClose}>
          Close
        </Button>
      </div>
    </Dialog>
  )
}
