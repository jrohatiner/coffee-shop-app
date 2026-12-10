import axios from 'axios'
import { useRouter } from 'next/router'
import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { jwtDecode } from 'jwt-decode'
import api from '../lib/api'
import {
  isSessionExpiredRedirectInFlight,
  registerUnauthorizedNavigator,
  resetSessionExpiredRedirectState,
  triggerSessionExpiredRedirect,
} from '../lib/authRedirect'
import { unrefTimer, type UserOut } from '../types/api'

const MAX_TIMEOUT_MS = 0x7fffffff

export type Decoded = {
  exp: number
  sub: string
  user_id?: number
  is_manager?: boolean
}

const TOKEN_STORAGE_KEY = 'token'

let storeToken: string | null = null
const listeners = new Set<() => void>()
const decodedCache = new Map<string, Decoded>()
const legacyRoleRequests = new Map<string, Promise<Decoded | null>>()

const emitChange = () => {
  listeners.forEach((listener) => listener())
}

const subscribeAuthStore = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const subscribeNoop = () => () => {}
const getNoopSnapshot = (): string | null => null
const getAuthStoreSnapshot = (): string | null => storeToken
const getServerAuthStoreSnapshot = (): string | null => null

const readStorageToken = (): string | null => {
  if (typeof localStorage === 'undefined') return null
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY)
  } catch {
    return null
  }
}

const writeStorageToken = (token: string): void => {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(TOKEN_STORAGE_KEY, token)
  } catch {
    // ignore storage write failures
  }
}

const removeStorageToken = (): void => {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(TOKEN_STORAGE_KEY)
  } catch {
    // ignore storage removal failures
  }
}

const getStandaloneSnapshot = (): string | null => {
  if (typeof localStorage !== 'undefined') {
    return readStorageToken()
  }
  return storeToken
}

const decodeValidCachedToken = (rawToken: string | null): Decoded | null => {
  if (!rawToken) return null

  const cached = decodedCache.get(rawToken)
  if (cached) {
    if (cached.exp * 1000 <= Date.now()) {
      decodedCache.delete(rawToken)
      return null
    }
    return cached
  }

  try {
    const raw = jwtDecode<Record<string, unknown>>(rawToken)
    if (
      !raw ||
      typeof raw !== 'object' ||
      typeof raw.exp !== 'number' ||
      typeof raw.sub !== 'string' ||
      raw.exp * 1000 <= Date.now()
    ) {
      return null
    }
    const decoded: Decoded = {
      exp: raw.exp,
      sub: raw.sub,
      ...(typeof raw.user_id === 'number' && Number.isFinite(raw.user_id)
        ? { user_id: raw.user_id }
        : {}),
      ...(typeof raw.is_manager === 'boolean'
        ? { is_manager: raw.is_manager }
        : {}),
    }
    decodedCache.set(rawToken, decoded)
    return decoded
  } catch {
    return null
  }
}

const updateStoreToken = (nextToken: string | null): void => {
  if (storeToken !== nextToken) {
    storeToken = nextToken
    emitChange()
  }
}

export const clearAuthToken = (): void => {
  removeStorageToken()
  updateStoreToken(null)
}

export const setAuthToken = (token: string | null): Decoded | null => {
  if (!token) {
    clearAuthToken()
    return null
  }

  const decoded = decodeValidCachedToken(token)
  if (!decoded) {
    clearAuthToken()
    return null
  }

  resetSessionExpiredRedirectState()
  writeStorageToken(token)
  updateStoreToken(token)
  return decoded
}

const getErrorStatus = (err: unknown): number | undefined => {
  if (axios.isAxiosError(err)) {
    return err.response?.status
  }
  if (err && typeof err === 'object' && 'response' in err) {
    const response = (err as { response?: unknown }).response
    if (response && typeof response === 'object' && 'status' in response) {
      const status = (response as { status?: unknown }).status
      if (typeof status === 'number') return status
    }
  }
  return undefined
}

export const resolveLegacyTokenClaims = (
  rawToken: string
): Promise<Decoded | null> => {
  const current = decodeValidCachedToken(rawToken)
  if (!current) return Promise.resolve(null)
  if (typeof current.is_manager === 'boolean') {
    return Promise.resolve(current)
  }

  const existing = legacyRoleRequests.get(rawToken)
  if (existing) return existing

  const request = Promise.resolve(api.get<UserOut>('/auth/me'))
    .then((res) => {
      const latest = decodeValidCachedToken(rawToken)
      if (!latest) return null
      const enriched: Decoded = {
        ...latest,
        ...(typeof res?.data?.id === 'number' && Number.isFinite(res.data.id)
          ? { user_id: res.data.id }
          : {}),
        is_manager: Boolean(res?.data?.is_manager),
      }
      decodedCache.set(rawToken, enriched)
      emitChange()
      return enriched
    })
    .catch((err: unknown) => {
      if (getErrorStatus(err) === 401) {
        if (storeToken === rawToken || readStorageToken() === rawToken) {
          clearAuthToken()
        }
        return null
      }
      const latest = decodeValidCachedToken(rawToken)
      if (!latest) return null
      const fallback: Decoded = {
        ...latest,
        is_manager: false,
      }
      decodedCache.set(rawToken, fallback)
      emitChange()
      return fallback
    })
    .finally(() => {
      legacyRoleRequests.delete(rawToken)
    })

  legacyRoleRequests.set(rawToken, request)
  return request
}

const syncAuthStoreFromStorage = (
  overrideToken?: string | null
): Decoded | null => {
  const rawToken =
    overrideToken !== undefined ? overrideToken : readStorageToken()
  if (!rawToken) {
    if (overrideToken === null) {
      removeStorageToken()
    }
    updateStoreToken(null)
    return null
  }

  const decoded = decodeValidCachedToken(rawToken)
  if (!decoded) {
    removeStorageToken()
    updateStoreToken(null)
    return null
  }

  if (overrideToken !== undefined && readStorageToken() !== rawToken) {
    writeStorageToken(rawToken)
  }
  updateStoreToken(rawToken)
  return decoded
}

type AuthContextValue = {
  user: Decoded | null
  token: string | null
  hydrated: boolean
}

const AuthContext = createContext<AuthContextValue | null>(null)

export const AuthProvider = ({ children }: { children: React.ReactNode }) => {
  const router = useRouter()
  const routerRef = useRef(router)
  routerRef.current = router
  const [hydrated, setHydrated] = useState(false)
  const [, setLegacyVersion] = useState(0)
  const rawToken = useSyncExternalStore(
    subscribeAuthStore,
    getAuthStoreSnapshot,
    getServerAuthStoreSnapshot
  )

  useEffect(() => {
    return registerUnauthorizedNavigator(
      (targetUrl) => {
        routerRef.current?.push(targetUrl)
      },
      () => routerRef.current?.asPath ?? routerRef.current?.pathname ?? null
    )
  }, [])

  useEffect(() => {
    syncAuthStoreFromStorage()
    setHydrated(true)

    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function'
    ) {
      return
    }

    const handleStorage = (event: StorageEvent) => {
      if (
        event.key !== undefined &&
        event.key !== null &&
        event.key !== TOKEN_STORAGE_KEY
      ) {
        return
      }
      if (
        event.key === TOKEN_STORAGE_KEY &&
        'newValue' in event &&
        event.newValue !== undefined
      ) {
        syncAuthStoreFromStorage(event.newValue)
      } else {
        syncAuthStoreFromStorage()
      }
    }

    const targetWindow = window
    targetWindow.addEventListener('storage', handleStorage)
    return () => {
      if (typeof targetWindow.removeEventListener === 'function') {
        targetWindow.removeEventListener('storage', handleStorage)
      }
    }
  }, [])

  const decodedToken = hydrated ? decodeValidCachedToken(rawToken) : null
  const tokenExp = decodedToken?.exp ?? null

  useEffect(() => {
    if (!hydrated || !rawToken || tokenExp === null) {
      return
    }

    const expMs = tokenExp * 1000
    let timer: ReturnType<typeof setTimeout> | null = null
    let cancelled = false

    const expireSession = () => {
      if (cancelled) return
      if (storeToken !== rawToken && readStorageToken() !== rawToken) {
        return
      }
      clearAuthToken()
      triggerSessionExpiredRedirect(
        routerRef.current?.asPath ?? routerRef.current?.pathname ?? null
      )
    }

    const scheduleExpiryCheck = () => {
      const remainingMs = expMs - Date.now()
      if (remainingMs <= 0) {
        expireSession()
        return
      }
      timer = setTimeout(
        () => {
          if (cancelled) return
          if (expMs - Date.now() <= 0) {
            expireSession()
          } else {
            scheduleExpiryCheck()
          }
        },
        Math.min(remainingMs, MAX_TIMEOUT_MS)
      )
      unrefTimer(timer)
    }

    scheduleExpiryCheck()

    return () => {
      cancelled = true
      if (timer !== null) {
        clearTimeout(timer)
      }
    }
  }, [hydrated, rawToken, tokenExp])

  const needsLegacyLookup =
    hydrated &&
    rawToken !== null &&
    decodedToken !== null &&
    typeof decodedToken.is_manager !== 'boolean'

  useEffect(() => {
    if (!needsLegacyLookup || !rawToken) return
    let active = true
    resolveLegacyTokenClaims(rawToken).then(() => {
      if (active) {
        setLegacyVersion((v) => v + 1)
      }
    })
    return () => {
      active = false
    }
  }, [needsLegacyLookup, rawToken])

  const isRoleReady = hydrated && !needsLegacyLookup
  const user = isRoleReady ? decodedToken : null
  const token = isRoleReady && decodedToken ? rawToken : null

  const contextValue = useMemo<AuthContextValue>(
    () => ({ user, token, hydrated: isRoleReady }),
    [user, token, isRoleReady]
  )

  return React.createElement(
    AuthContext.Provider,
    { value: contextValue },
    children
  )
}

export const useAuthToken = (): string | null => {
  const context = useContext(AuthContext)
  const hasProvider = context !== null
  const standaloneRawToken = useSyncExternalStore(
    hasProvider ? subscribeNoop : subscribeAuthStore,
    hasProvider ? getNoopSnapshot : getStandaloneSnapshot,
    getServerAuthStoreSnapshot
  )

  if (hasProvider) {
    return context.token
  }
  return decodeValidCachedToken(standaloneRawToken) ? standaloneRawToken : null
}

export const useAuthUser = (): Decoded | null => {
  const context = useContext(AuthContext)
  const hasProvider = context !== null
  const standaloneRawToken = useSyncExternalStore(
    hasProvider ? subscribeNoop : subscribeAuthStore,
    hasProvider ? getNoopSnapshot : getStandaloneSnapshot,
    getServerAuthStoreSnapshot
  )

  return hasProvider ? context.user : decodeValidCachedToken(standaloneRawToken)
}

export const useAuth = (): Decoded | null => {
  const context = useContext(AuthContext)
  const r = useRouter()
  const routerRef = useRef(r)
  routerRef.current = r
  const hasRedirectedRef = useRef(false)

  const hasProvider = context !== null
  const standaloneRawToken = useSyncExternalStore(
    hasProvider ? subscribeNoop : subscribeAuthStore,
    hasProvider ? getNoopSnapshot : getStandaloneSnapshot,
    getServerAuthStoreSnapshot
  )

  const isReady = hasProvider ? context.hydrated : true
  const user = hasProvider
    ? context.user
    : decodeValidCachedToken(standaloneRawToken)

  useEffect(() => {
    if (user) {
      hasRedirectedRef.current = false
      if (!hasProvider) {
        syncAuthStoreFromStorage()
      }
      return
    }

    if (!isReady) {
      return
    }

    const reconciled = syncAuthStoreFromStorage()
    if (!reconciled && !hasRedirectedRef.current) {
      hasRedirectedRef.current = true
      if (
        !isSessionExpiredRedirectInFlight() &&
        routerRef.current?.pathname !== '/login'
      ) {
        routerRef.current?.push('/login')
      }
    }
  }, [hasProvider, isReady, user, standaloneRawToken])

  return user
}
