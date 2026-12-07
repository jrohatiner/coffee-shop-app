'use client'
import { useRouter } from 'next/router'
import { useAuth } from '../hooks/useAuth'
import { memo, useCallback, useEffect, useId, useRef, useState } from 'react'
import api from '../lib/api'
import Input from '../components/ui/Input'
import Button from '../components/ui/Button'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import { toast } from '../components/ui/use-toast'
import { useFocusHandoff } from '../hooks/useFocusHandoff'
import { getApiErrorDetail, type UserOut } from '../types/api'

export type UserItem = UserOut

export const CreateUserForm = memo(function CreateUserForm({
  onCreated,
}: {
  onCreated: () => void
}) {
  const managerCheckboxId = useId()
  const [form, setForm] = useState({
    username: '',
    password: '',
    is_manager: false,
  })
  const [errors, setErrors] = useState<{
    username?: string
    password?: string
  }>({})
  const [createError, setCreateError] = useState<string | null>(null)

  const create = async () => {
    setCreateError(null)
    const missingUsername = !form.username.trim()
    const missingPassword = !form.password.trim()
    if (missingUsername || missingPassword) {
      setErrors({
        username: missingUsername ? 'Username is required.' : undefined,
        password: missingPassword ? 'Password is required.' : undefined,
      })
      toast({
        title: 'Error',
        description: 'Username and password are required',
        variant: 'destructive',
      })
      return
    }

    setErrors({})
    try {
      await api.post('/users', form)
      setCreateError(null)
      toast({ title: 'User created', description: form.username })
      setForm({ username: '', password: '', is_manager: false })
      onCreated()
    } catch (e: unknown) {
      const detail = getApiErrorDetail(e, '')
      setCreateError(
        detail ? `Failed to create user: ${detail}` : 'Failed to create user.'
      )
      toast({
        title: 'Error',
        description: 'Failed to create',
        variant: 'destructive',
      })
    }
  }

  return (
    <div className="border rounded p-4 flex flex-col gap-3 max-w-lg">
      <h2 className="font-semibold">Create</h2>
      <Input
        label="Username"
        name="username"
        autoComplete="off"
        value={form.username}
        error={errors.username}
        aria-invalid={Boolean(errors.username || createError) || undefined}
        aria-describedby={createError ? 'users-create-error' : undefined}
        onChange={(e) => {
          const val = (e.target as HTMLInputElement).value
          setForm((prev) => ({ ...prev, username: val }))
          if (val.trim()) {
            setErrors((prev) =>
              prev.username ? { ...prev, username: undefined } : prev
            )
          }
        }}
      />
      <Input
        label="Password"
        name="password"
        type="password"
        autoComplete="new-password"
        value={form.password}
        error={errors.password}
        aria-invalid={Boolean(errors.password || createError) || undefined}
        aria-describedby={createError ? 'users-create-error' : undefined}
        onChange={(e) => {
          const val = (e.target as HTMLInputElement).value
          setForm((prev) => ({ ...prev, password: val }))
          if (val.trim()) {
            setErrors((prev) =>
              prev.password ? { ...prev, password: undefined } : prev
            )
          }
        }}
      />
      <label
        htmlFor={managerCheckboxId}
        className="flex items-center gap-2 text-sm font-medium text-gray-800"
      >
        <input
          id={managerCheckboxId}
          type="checkbox"
          checked={form.is_manager}
          onChange={(e) =>
            setForm((prev) => ({
              ...prev,
              is_manager: (e.target as HTMLInputElement).checked,
            }))
          }
        />
        <span>Manager</span>
      </label>
      <FormErrorBanner id="users-create-error" message={createError} />
      <Button className="self-start" onClick={create}>
        Create User
      </Button>
    </div>
  )
})

export const UserRow = memo(function UserRow({
  user,
  onDelete,
  onRegisterDeleteButton,
}: {
  user: UserItem
  onDelete: (id: number) => void
  onRegisterDeleteButton?: (id: number, el: HTMLButtonElement | null) => void
}) {
  const setDeleteButtonRef = useCallback(
    (el: HTMLButtonElement | null) => {
      onRegisterDeleteButton?.(user.id, el)
    },
    [onRegisterDeleteButton, user.id]
  )

  return (
    <li className="flex justify-between items-center">
      <span>
        {user.username} {user.is_manager ? '(Manager)' : ''}
      </span>
      <Button
        ref={setDeleteButtonRef}
        contextLabel={`user ${user.username}`}
        onClick={() => onDelete(user.id)}
      >
        Delete
      </Button>
    </li>
  )
})

export default function Users() {
  const user = useAuth()
  const router = useRouter()
  const routerRef = useRef(router)
  routerRef.current = router
  const hasRedirectedRef = useRef(false)
  const isNonManager = user?.is_manager === false
  const userKey = user && !isNonManager ? (user.sub ?? true) : null
  const [users, setUsers] = useState<UserItem[]>([])
  const [isLoading, setIsLoading] = useState<boolean>(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const requestSeqRef = useRef(0)
  const usersRef = useRef<UserItem[]>(users)
  usersRef.current = users
  const existingUsersHeadingRef = useRef<HTMLHeadingElement | null>(null)
  const deleteButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const { prepareFocusHandoff } = useFocusHandoff()

  const registerDeleteButton = useCallback(
    (id: number, el: HTMLButtonElement | null) => {
      if (el) {
        deleteButtonRefs.current.set(id, el)
      } else {
        deleteButtonRefs.current.delete(id)
      }
    },
    []
  )

  const load = useCallback(() => {
    const seq = ++requestSeqRef.current
    setIsLoading(true)
    setLoadError(null)
    return api
      .get('/users')
      .then((r) => {
        if (seq !== requestSeqRef.current) return
        if (!Array.isArray(r?.data)) {
          usersRef.current = []
          setUsers([])
          setLoadError('Invalid users response from server')
          setIsLoading(false)
          return
        }
        usersRef.current = r.data
        setUsers(r.data)
        setLoadError(null)
        setIsLoading(false)
      })
      .catch((err: unknown) => {
        if (seq !== requestSeqRef.current) return
        const fallback =
          'Manager permissions are required to view and manage users.'
        const detail = getApiErrorDetail(err, fallback)
        usersRef.current = []
        setUsers([])
        setLoadError(detail.trim() || fallback)
        setIsLoading(false)
        toast({
          title: 'Error',
          description: 'Manager only',
          variant: 'destructive',
        })
      })
  }, [])

  useEffect(() => {
    if (!isNonManager) {
      hasRedirectedRef.current = false
      return
    }
    if (!hasRedirectedRef.current) {
      hasRedirectedRef.current = true
      routerRef.current?.push('/orders')
    }
  }, [isNonManager])

  useEffect(() => {
    if (userKey) load()
  }, [userKey, load])

  const del = useCallback(
    async (id: number) => {
      const snapshot = usersRef.current
      const deletedIdx = snapshot.findIndex((u) => u.id === id)
      const nextNeighborId =
        deletedIdx >= 0 ? snapshot[deletedIdx + 1]?.id : undefined
      const prevNeighborId =
        deletedIdx > 0 ? snapshot[deletedIdx - 1]?.id : undefined

      const handoff = prepareFocusHandoff(
        deleteButtonRefs.current.get(id),
        () => {
          const currentUsers = usersRef.current
          const candidates: (HTMLElement | string | null | undefined)[] = []
          if (nextNeighborId !== undefined) {
            candidates.push(deleteButtonRefs.current.get(nextNeighborId))
          }
          if (deletedIdx >= 0 && currentUsers.length > 0) {
            const adjacentUser =
              currentUsers[Math.min(deletedIdx, currentUsers.length - 1)]
            if (adjacentUser) {
              candidates.push(deleteButtonRefs.current.get(adjacentUser.id))
            }
          }
          if (prevNeighborId !== undefined) {
            candidates.push(deleteButtonRefs.current.get(prevNeighborId))
          }
          candidates.push(
            existingUsersHeadingRef.current,
            '#existing-users-heading'
          )
          return candidates
        }
      )

      try {
        await api.delete(`/users/${id}`)
        toast({ title: 'User deleted' })
        await load()
        handoff.commit()
      } catch {
        handoff.cancel()
        toast({
          title: 'Error',
          description: 'Failed to delete',
          variant: 'destructive',
        })
      }
    },
    [load, prepareFocusHandoff]
  )

  if (!user || isNonManager) return null

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-bold">User Management</h1>
      {user.is_manager !== false && <CreateUserForm onCreated={load} />}
      <div className="border rounded p-4 flex flex-col gap-2">
        <h2
          id="existing-users-heading"
          ref={existingUsersHeadingRef}
          tabIndex={-1}
          className="font-semibold"
        >
          Existing
        </h2>
        {isLoading && (
          <div
            role="status"
            aria-live="polite"
            className="text-sm text-gray-700"
          >
            Loading users...
          </div>
        )}
        {!isLoading && loadError && (
          <FormErrorBanner id="users-access-error" message={loadError} />
        )}
        {!isLoading && !loadError && users.length === 0 && (
          <div
            role="status"
            aria-live="polite"
            className="text-sm text-gray-700"
          >
            No users found.
          </div>
        )}
        {!loadError && (
          <ul
            aria-labelledby="existing-users-heading"
            className="flex flex-col gap-2"
          >
            {users.map((u) => (
              <UserRow
                key={u.id}
                user={u}
                onDelete={del}
                onRegisterDeleteButton={registerDeleteButton}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
