import axios from 'axios'
import { getActiveSocketId } from '../hooks/useSocket'
import { clearAuthToken } from '../hooks/useAuth'
import { getApiErrorStatus } from '../types/api'
import { isAuthTokenUrl, triggerSessionExpiredRedirect } from './authRedirect'

export const SOCKET_ID_HEADER = 'X-Socket-Id'

export const resolveApiBaseUrl = (): string => {
  const configured = process.env.NEXT_PUBLIC_API_URL?.trim()
  if (configured) {
    const normalized = configured.replace(/\/+$/, '')
    return normalized || '/api'
  }
  return process.env.NODE_ENV === 'production'
    ? '/api'
    : 'http://localhost:8000'
}

const api = axios.create({ baseURL: resolveApiBaseUrl() })

api.interceptors.request.use((cfg) => {
  if (typeof window !== 'undefined') {
    const token = localStorage.getItem('token')
    if (token && cfg.headers) cfg.headers.Authorization = `Bearer ${token}`
  }
  const socketId = getActiveSocketId()
  if (cfg.headers) {
    if (socketId) {
      if (typeof cfg.headers.set === 'function') {
        cfg.headers.set(SOCKET_ID_HEADER, socketId)
      } else {
        ;(cfg.headers as Record<string, unknown>)[SOCKET_ID_HEADER] = socketId
      }
    } else if (typeof cfg.headers.delete === 'function') {
      cfg.headers.delete(SOCKET_ID_HEADER)
    } else {
      delete (cfg.headers as Record<string, unknown>)[SOCKET_ID_HEADER]
    }
  }
  return cfg
})

api.interceptors.response.use(
  (response) => response,
  (error: unknown) => {
    const requestUrl =
      error &&
      typeof error === 'object' &&
      'config' in error &&
      error.config &&
      typeof error.config === 'object' &&
      'url' in error.config &&
      typeof (error.config as { url?: unknown }).url === 'string'
        ? (error.config as { url: string }).url
        : undefined

    if (getApiErrorStatus(error) === 401 && !isAuthTokenUrl(requestUrl)) {
      clearAuthToken()
      triggerSessionExpiredRedirect()
    }
    return Promise.reject(error)
  }
)

export default api
