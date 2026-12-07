'use client'
import { useRouter } from 'next/router'
import { useEffect, useRef } from 'react'
import { useAuth } from '../hooks/useAuth'

export default function Home() {
  const user = useAuth()
  const router = useRouter()
  const routerRef = useRef(router)
  routerRef.current = router
  const hasRedirectedRef = useRef(false)

  useEffect(() => {
    if (!user) {
      hasRedirectedRef.current = false
      return
    }
    if (!hasRedirectedRef.current) {
      hasRedirectedRef.current = true
      routerRef.current?.push(user.is_manager ? '/dashboard' : '/orders')
    }
  }, [user])

  return null
}
