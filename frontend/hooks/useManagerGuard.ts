import { useRouter } from 'next/router'
import { useEffect, useRef } from 'react'
import { type Decoded, useAuth } from './useAuth'

export const useManagerGuard = (redirectTo = '/orders'): Decoded | null => {
  const user = useAuth()
  const router = useRouter()
  const routerRef = useRef(router)
  routerRef.current = router
  const hasRedirectedRef = useRef(false)
  const isNonManager = user?.is_manager === false

  useEffect(() => {
    if (!isNonManager) {
      hasRedirectedRef.current = false
      return
    }
    if (!hasRedirectedRef.current) {
      hasRedirectedRef.current = true
      routerRef.current?.push(redirectTo)
    }
  }, [isNonManager, redirectTo])

  if (!user || isNonManager) {
    return null
  }

  return user
}
