import { toast } from '../components/ui/use-toast'

export const SESSION_EXPIRED_REASON = 'session_expired'
export const SESSION_EXPIRED_MESSAGE =
  'Your session has expired. Please sign in again.'

type UnauthorizedNavigator = (targetUrl: string) => void

let registeredNavigator: UnauthorizedNavigator | null = null
let registeredCurrentPathReader: (() => string | null | undefined) | null = null
let sessionExpiredRedirectInFlight = false

export const isAuthTokenUrl = (url?: string): boolean => {
  if (!url) return false
  const withoutQuery = url.split('?')[0]?.split('#')[0] ?? ''
  const trimmed = withoutQuery.replace(/\/+$/, '')
  return trimmed === '/auth/token' || trimmed.endsWith('/auth/token')
}

export const isSafeNextPath = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return false
  if (trimmed.includes('\\') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return false
  }
  try {
    const parsed = new URL(trimmed, 'http://localhost')
    if (parsed.origin !== 'http://localhost') return false
    if (!parsed.pathname.startsWith('/') || parsed.pathname === '/login') {
      return false
    }
    return true
  } catch {
    return false
  }
}

export const buildSessionExpiredLoginUrl = (
  currentPath?: string | null
): string => {
  const params = new URLSearchParams({ reason: SESSION_EXPIRED_REASON })
  if (
    isSafeNextPath(currentPath) &&
    currentPath !== '/' &&
    currentPath !== '/login'
  ) {
    params.set('next', currentPath)
  }
  return `/login?${params.toString()}`
}

export const registerUnauthorizedNavigator = (
  navigator: UnauthorizedNavigator,
  readCurrentPath?: () => string | null | undefined
): (() => void) => {
  registeredNavigator = navigator
  registeredCurrentPathReader = readCurrentPath ?? null
  return () => {
    if (registeredNavigator === navigator) {
      registeredNavigator = null
      registeredCurrentPathReader = null
    }
  }
}

export const isSessionExpiredRedirectInFlight = (): boolean =>
  sessionExpiredRedirectInFlight

export const resetSessionExpiredRedirectState = (): void => {
  sessionExpiredRedirectInFlight = false
}

export const triggerSessionExpiredRedirect = (
  currentPathOverride?: string | null
): boolean => {
  if (sessionExpiredRedirectInFlight) {
    return false
  }

  const currentPath =
    currentPathOverride ??
    registeredCurrentPathReader?.() ??
    (typeof window !== 'undefined' && window.location
      ? `${window.location.pathname}${window.location.search}`
      : null)

  const currentPathname = currentPath?.split('?')[0] ?? null
  if (currentPathname === '/login') {
    return false
  }

  sessionExpiredRedirectInFlight = true
  toast({
    title: 'Session expired',
    description: SESSION_EXPIRED_MESSAGE,
    variant: 'destructive',
  })

  const targetUrl = buildSessionExpiredLoginUrl(currentPath)
  if (registeredNavigator) {
    registeredNavigator(targetUrl)
  } else if (
    typeof window !== 'undefined' &&
    window.location &&
    typeof window.location.assign === 'function'
  ) {
    window.location.assign(targetUrl)
  }
  return true
}
