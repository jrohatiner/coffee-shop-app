'use client'
import React, { useState } from 'react'
import { useRouter } from 'next/router'
import api from '../lib/api'
import { resolveLegacyTokenClaims, setAuthToken } from '../hooks/useAuth'
import Input from '../components/ui/Input'
import Button from '../components/ui/Button'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import { toast } from '../components/ui/use-toast'
import { useSubmitGuard } from '../hooks/useSubmitGuard'
import { getApiErrorDetail, type Token } from '../types/api'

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
        const decoded = setAuthToken(res.data.access_token)
        let isManager = decoded?.is_manager
        if (decoded && typeof isManager !== 'boolean') {
          const resolved = await resolveLegacyTokenClaims(res.data.access_token)
          isManager = resolved?.is_manager
        }
        r.push(isManager ? '/dashboard' : '/orders')
      } catch (err: unknown) {
        const missingUsername = !username.trim()
        const missingPassword = !password.trim()
        const detail = getApiErrorDetail(err, '')
        toast({
          title: 'Login failed',
          description: detail || 'Invalid credentials',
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
          detail ||
            'Login failed: Invalid credentials. Check your username and password and try again.'
        )
      }
    })
  }

  return (
    <div className="px-4 py-6 sm:p-6 max-w-md mx-auto flex flex-col gap-3">
      <h1 className="text-2xl font-bold">Login</h1>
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
