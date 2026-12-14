'use client'
import React, { useEffect, useState } from 'react'
import { useRouter } from 'next/router'
import api from '../lib/api'
import { resolveLegacyTokenClaims, setAuthToken } from '../hooks/useAuth'
import { useSubmitGuard } from '../hooks/useSubmitGuard'
import {
  isSafeNextPath,
  resetSessionExpiredRedirectState,
  SESSION_EXPIRED_MESSAGE,
  SESSION_EXPIRED_REASON,
} from '../lib/authRedirect'
import Input from '../components/ui/Input'
import Button from '../components/ui/Button'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import { toast } from '../components/ui/use-toast'
import { useSubmitGuard } from '../hooks/useSubmitGuard'
import { getApiErrorDetail, getApiErrorStatus, type Token } from '../types/api'

const readQueryParam = (
  query: Record<string, string | string[] | undefined> | undefined,
  key: string
): string | null => {
  const fromRouter = query?.[key]
  if (typeof fromRouter === 'string') return fromRouter
  if (Array.isArray(fromRouter) && typeof fromRouter[0] === 'string') {
    return fromRouter[0]
  }
  if (typeof window !== 'undefined' && window.location?.search) {
    return new URLSearchParams(window.location.search).get(key)
  }
  return null
}

export default function Login() {
  const r = useRouter()
  const [username, setU] = useState('')
  const [password, setP] = useState('')
  const [errors, setErrors] = useState<{
    username?: string
    password?: string
  }>({})
  const [formError, setFormError] = useState<string | null>(null)
  const { isSubmitting, run } = useSubmitGuard()
  const [sessionNotice, setSessionNotice] = useState<string | null>(() =>
    readQueryParam(r?.query, 'reason') === SESSION_EXPIRED_REASON
      ? SESSION_EXPIRED_MESSAGE
      : null
  )
  const { isSubmitting, run } = useSubmitGuard()

  useEffect(() => {
    resetSessionExpiredRedirectState()
  }, [])

  useEffect(() => {
    const reason = readQueryParam(r?.query, 'reason')
    if (reason === SESSION_EXPIRED_REASON) {
      setSessionNotice(SESSION_EXPIRED_MESSAGE)
    } else if (r?.isReady) {
      setSessionNotice(null)
    }
  }, [r?.isReady, r?.query])

  const submit = (e?: React.FormEvent) => {
    e?.preventDefault()
    return run(async () => {
      setFormError(null)
      try {
        const form = new URLSearchParams({ username, password })
        const res = await api.post<Token>('/auth/token', form, {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        })
        setErrors({})
        setSessionNotice(null)
        const decoded = setAuthToken(res.data.access_token)
        let isManager = decoded?.is_manager
        if (decoded && typeof isManager !== 'boolean') {
          const resolved = await resolveLegacyTokenClaims(res.data.access_token)
          isManager = resolved?.is_manager
        }
        const rawNext = readQueryParam(r?.query, 'next')
        const destination = isSafeNextPath(rawNext)
          ? rawNext
          : isManager
            ? '/dashboard'
            : '/orders'
        r.push(destination)
      } catch (err: unknown) {
        const missingUsername = !username.trim()
        const missingPassword = !password.trim()
        const status = getApiErrorStatus(err)

        if (status === 503 || (typeof status === 'number' && status >= 500)) {
          const message =
            'Authentication service is temporarily busy or unavailable. Please wait a moment and try again.'
          toast({
            title: 'Service unavailable',
            description: message,
            variant: 'destructive',
          })
          setErrors({})
          setFormError(message)
          return
        }

        if (status === undefined) {
          if (missingUsername || missingPassword) {
            toast({
              title: 'Login failed',
              description: 'Invalid credentials',
              variant: 'destructive',
            })
            setErrors({
              username: missingUsername ? 'Username is required.' : undefined,
              password: missingPassword ? 'Password is required.' : undefined,
            })
            return
          }
          const message =
            'Unable to reach the server. Check your internet connection and try again.'
          toast({
            title: 'Connection error',
            description: message,
            variant: 'destructive',
          })
          setErrors({})
          setFormError(message)
          return
        }

        if (status === 401 || status === 400) {
          toast({
            title: 'Login failed',
            description: 'Invalid credentials',
            variant: 'destructive',
          })
          if (missingUsername || missingPassword) {
            setErrors({
              username: missingUsername ? 'Username is required.' : undefined,
              password: missingPassword ? 'Password is required.' : undefined,
            })
            return
          }
          setErrors({})
          setFormError(
            'Login failed: Invalid credentials. Check your username and password and try again.'
          )
          return
        }

        const detail = getApiErrorDetail(
          err,
          'Unable to sign in right now. Please try again.'
        )
        toast({
          title: 'Login failed',
          description: detail,
          variant: 'destructive',
        })
        setErrors({})
        setFormError(detail)
      }
    })
  }

  return (
    <div className="px-4 py-6 sm:p-6 max-w-md mx-auto flex flex-col gap-3">
      <h1 className="text-2xl font-bold">Login</h1>
      {sessionNotice && (
        <div
          id="login-session-expired"
          role="status"
          aria-live="polite"
          className="rounded-lg border border-warning-border bg-warning-surface px-4 py-3 text-sm font-medium text-warning-ink"
        >
          {sessionNotice}
        </div>
      )}
      <form onSubmit={submit} className="flex flex-col gap-3" noValidate>
        <Input
          id="login-username"
          label="Username"
          name="username"
          placeholder="Username"
          autoComplete="username"
          value={username}
          error={errors.username}
          aria-invalid={Boolean(errors.username || formError) || undefined}
          aria-describedby={formError ? 'login-form-error' : undefined}
          onChange={(e) => {
            const val = (e.target as HTMLInputElement).value
            setU(val)
            if (val.trim()) {
              setErrors((prev) =>
                prev.username ? { ...prev, username: undefined } : prev
              )
            }
          }}
        />
        <Input
          id="login-password"
          label="Password"
          name="password"
          placeholder="Password"
          type="password"
          autoComplete="current-password"
          value={password}
          error={errors.password}
          aria-invalid={Boolean(errors.password || formError) || undefined}
          aria-describedby={formError ? 'login-form-error' : undefined}
          onChange={(e) => {
            const val = (e.target as HTMLInputElement).value
            setP(val)
            if (val.trim()) {
              setErrors((prev) =>
                prev.password ? { ...prev, password: undefined } : prev
              )
            }
          }}
        />
        <FormErrorBanner id="login-form-error" message={formError} />
        <Button
          type="submit"
          className="self-start"
          isLoading={isSubmitting}
          loadingText="Signing in..."
        >
          Sign in
        </Button>
      </form>
    </div>
  )
}
