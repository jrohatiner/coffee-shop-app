import axios from 'axios'

export interface UserOut {
  id: number
  username: string
  is_manager?: boolean
}

export interface ProductOut {
  id: number
  name: string
  price: number
  stock: number
}

export interface StockDeltaOut {
  updated: ProductOut[]
  deleted_ids: number[]
}

export type OrderStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled'

export interface OrderItemCreate {
  product_id: number
  quantity: number
}

export interface OrderCreate {
  status?: OrderStatus
  items: OrderItemCreate[]
}

export interface OrderItemOut {
  id: number
  product_id: number
  quantity: number
  product: ProductOut
  subtotal?: number
}

export interface OrderSummaryOut {
  id: number
  status: string
  created_at: string
  total_price?: number
}

export interface OrderOut {
  id: number
  user_id?: number | null
  status: string
  created_at: string
  items: OrderItemOut[]
  total_price?: number
}

export interface SalesReportOut {
  id: number
  report_type: string
  total_sales: number
  created_at: string
}

export interface DashboardSummary {
  totalSales: number
  recentOrders?: OrderSummaryOut[]
}

export interface Token {
  access_token: string
  token_type: string
}

export interface FastApiValidationError {
  loc?: Array<string | number>
  msg?: string
  type?: string
}

export interface ApiErrorPayload {
  detail?: string | FastApiValidationError[]
}

const VALIDATION_LOC_PREFIXES = new Set([
  'body',
  'query',
  'path',
  'header',
  'cookie',
])

function formatValidationDetail(detail: unknown): string | null {
  if (typeof detail === 'string') {
    const trimmed = detail.trim()
    return trimmed.length > 0 ? detail : null
  }
  if (!Array.isArray(detail)) {
    return null
  }

  const seen = new Set<string>()
  const messages: string[] = []

  for (const item of detail) {
    if (!item || typeof item !== 'object') {
      continue
    }
    const record = item as { loc?: unknown; msg?: unknown }
    const rawMsg = typeof record.msg === 'string' ? record.msg.trim() : ''
    if (!rawMsg) {
      continue
    }

    let fieldPath = ''
    if (Array.isArray(record.loc)) {
      const segments = record.loc.filter(
        (seg): seg is string | number =>
          typeof seg === 'string' || typeof seg === 'number'
      )
      const trimmedSegments =
        segments.length > 1 &&
        typeof segments[0] === 'string' &&
        VALIDATION_LOC_PREFIXES.has(segments[0])
          ? segments.slice(1)
          : segments.length === 1 &&
              typeof segments[0] === 'string' &&
              VALIDATION_LOC_PREFIXES.has(segments[0])
            ? []
            : segments
      fieldPath = trimmedSegments.map(String).join('.')
    }

    const formatted = fieldPath ? `${fieldPath}: ${rawMsg}` : rawMsg
    if (!seen.has(formatted)) {
      seen.add(formatted)
      messages.push(formatted)
    }
  }

  return messages.length > 0 ? messages.join('; ') : null
}

export function getApiErrorStatus(error: unknown): number | undefined {
  if (axios.isAxiosError(error)) {
    return error.response?.status
  }
  if (error && typeof error === 'object' && 'response' in error) {
    const response = (error as { response?: unknown }).response
    if (response && typeof response === 'object' && 'status' in response) {
      const status = (response as { status?: unknown }).status
      if (typeof status === 'number') {
        return status
      }
    }
  }
  return undefined
}

export function getApiErrorDetail(error: unknown, fallback: string): string {
  if (axios.isAxiosError<ApiErrorPayload>(error)) {
    const formatted = formatValidationDetail(error.response?.data?.detail)
    if (formatted) {
      return formatted
    }
  }
  if (error && typeof error === 'object' && 'response' in error) {
    const response = (error as { response?: unknown }).response
    if (response && typeof response === 'object' && 'data' in response) {
      const data = (response as { data?: unknown }).data
      if (data && typeof data === 'object' && 'detail' in data) {
        const formatted = formatValidationDetail(
          (data as { detail?: unknown }).detail
        )
        if (formatted) {
          return formatted
        }
      }
    }
  }
  return fallback
}

export function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (
    typeof timer === 'object' &&
    timer !== null &&
    'unref' in timer &&
    typeof timer.unref === 'function'
  ) {
    timer.unref()
  }
}
