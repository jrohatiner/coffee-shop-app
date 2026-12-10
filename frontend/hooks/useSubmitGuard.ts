import { useCallback, useEffect, useRef, useState } from 'react'

export interface SubmitGuard {
  isSubmitting: boolean
  run: <T>(fn: () => Promise<T> | T) => Promise<T | undefined>
}

export function useSubmitGuard(): SubmitGuard {
  const lockRef = useRef(false)
  const mountedRef = useRef(true)
  const [isSubmitting, setIsSubmitting] = useState(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const run = useCallback(
    async <T>(fn: () => Promise<T> | T): Promise<T | undefined> => {
      if (lockRef.current) {
        return undefined
      }
      lockRef.current = true
      setIsSubmitting(true)
      try {
        return await fn()
      } finally {
        lockRef.current = false
        if (mountedRef.current) {
          setIsSubmitting(false)
        }
      }
    },
    []
  )

  return { isSubmitting, run }
}

export default useSubmitGuard
