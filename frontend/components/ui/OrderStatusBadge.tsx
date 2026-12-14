import React from 'react'
import { twMerge } from 'tailwind-merge'
import { formatOrderStatus, OrderStatus } from '../../lib/orderState'

const STATUS_BADGE_CLASSES: Record<OrderStatus, string> = {
  pending:
    'bg-status-pending-bg border-status-pending-border text-status-pending-text',
  in_progress:
    'bg-status-in-progress-bg border-status-in-progress-border text-status-in-progress-text',
  completed:
    'bg-status-completed-bg border-status-completed-border text-status-completed-text',
  cancelled:
    'bg-status-cancelled-bg border-status-cancelled-border text-status-cancelled-text',
}

const NEUTRAL_BADGE_CLASSES =
  'bg-status-neutral-bg border-status-neutral-border text-status-neutral-text'

export type OrderStatusBadgeProps = {
  status: string
  className?: string
}

export const OrderStatusBadge = ({
  status,
  className,
}: OrderStatusBadgeProps) => {
  const normalized = status.trim().toLowerCase()
  const toneClasses =
    normalized in STATUS_BADGE_CLASSES
      ? STATUS_BADGE_CLASSES[normalized as OrderStatus]
      : NEUTRAL_BADGE_CLASSES

  return (
    <span
      data-status={normalized || undefined}
      className={twMerge(
        'inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border whitespace-nowrap',
        toneClasses,
        className
      )}
    >
      {formatOrderStatus(status)}
    </span>
  )
}

export default OrderStatusBadge
