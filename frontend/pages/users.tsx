'use client'
import { useRouter } from 'next/router'
import { clearAuthToken, useAuth } from '../hooks/useAuth'
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import api from '../lib/api'
import Input from '../components/ui/Input'
import Button from '../components/ui/Button'
import ConfirmDialog from '../components/ui/ConfirmDialog'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import { toast } from '../components/ui/use-toast'
import { useFocusHandoff } from '../hooks/useFocusHandoff'
import {
  getApiErrorDetail,
  getApiErrorStatus,
  type UserOut,
} from '../types/api'

export type UserItem = UserOut

export const CreateUserForm = memo(function CreateUserForm({
  onCreated,
  onUnauthorized,
}: {
  onCreated: () => void
  onUnauthorized?: (err: unknown) => void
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
      if (getApiErrorStatus(e) === 401 && onUnauthorized) {
        onUnauthorized(e)
        return
      }
      const detail = getApiErrorDetail(e, '')
      setCreateError(
        detail ? `Failed to create user: ${detail}` : 'Failed to create user.'
      )
      toast({
        title: 'Error',
        description: detail || 'Failed to create',
        variant: 'destructive',
      })
    }
  }

  return (
    <div className="border rounded p-4 space-y-3 max-w-lg">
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
      <Button variant="primary" onClick={create}>
        Create User
      </Button>
    </div>
  )
})

export const UserRow = memo(function UserRow({
  user,
  onDelete,
  onRegisterDeleteButton,
  deleteDisabled = false,
  deleteDisabledReason,
}: {
  user: UserItem
  onDelete: (id: number) => void
  onRegisterDeleteButton?: (id: number, el: HTMLButtonElement | null) => void
  deleteDisabled?: boolean
  deleteDisabledReason?: string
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
        variant="destructive"
        contextLabel={`user ${user.username}`}
        disabled={deleteDisabled}
        title={deleteDisabledReason}
        onClick={() => {
          if (!deleteDisabled) {
            onDelete(user.id)
          }
        }}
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
  const [pendingDeleteUser, setPendingDeleteUser] = useState<UserItem | null>(
    null
  )
  const [isDeleting, setIsDeleting] = useState<boolean>(false)
  const [isLoading, setIsLoading] = useState<boolean>(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const requestSeqRef = useRef(0)
  const usersRef = useRef<UserItem[]>(users)
  usersRef.current = users
  const existingUsersHeadingRef = useRef<HTMLHeadingElement | null>(null)
  const deleteButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const confirmDeleteButtonRef = useRef<HTMLButtonElement>(null)
  const isDeletingRef = useRef(false)
  const { prepareFocusHandoff } = useFocusHandoff()

  const handleUnauthorized = useCallback((err: unknown): string => {
    clearAuthToken()
    const detail = getApiErrorDetail(
      err,
      'Your session has expired. Please sign in again.'
    )
    toast({
      title: 'Session expired',
      description: detail,
      variant: 'destructive',
    })
    routerRef.current?.push('/login')
    return detail
  }, [])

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
        if (getApiErrorStatus(err) === 401) {
          const detail = handleUnauthorized(err)
          usersRef.current = []
          setUsers([])
          setLoadError(detail)
          setIsLoading(false)
          return
        }
        const status = getApiErrorStatus(err)
        const fallback =
          status === 403
            ? 'Manager permissions are required to view and manage users.'
            : 'Failed to load users.'
        const detail = getApiErrorDetail(err, fallback).trim() || fallback
        usersRef.current = []
        setUsers([])
        setLoadError(detail)
        setIsLoading(false)
        toast({
          title: 'Error',
          description: detail,
          variant: 'destructive',
        })
      })
  }, [handleUnauthorized])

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

  const requestDeleteUser = useCallback((id: number) => {
    const target = usersRef.current.find((u) => u.id === id)
    if (target) {
      setPendingDeleteUser(target)
    }
  }, [])

  const handleDismissDeleteModal = useCallback(() => {
    if (!isDeletingRef.current) {
      setPendingDeleteUser(null)
    }
  }, [])

  const del = useCallback(
    async (id: number) => {
      const snapshot = usersRef.current
      const deletedIdx = snapshot.findIndex((u) => u.id === id)
      const nextNeighborId =
        deletedIdx >= 0 ? snapshot[deletedIdx + 1]?.id : undefined
      const prevNeighborId =
        deletedIdx > 0 ? snapshot[deletedIdx - 1]?.id : undefined

      const handoff = prepareFocusHandoff(
        confirmDeleteButtonRef.current ?? deleteButtonRefs.current.get(id),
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
        setPendingDeleteUser(null)
        handoff.commit()
      } catch (err: unknown) {
        handoff.cancel()
        setPendingDeleteUser(null)
        if (getApiErrorStatus(err) === 401) {
          handleUnauthorized(err)
          return
        }
        toast({
          title: 'Error',
          description: getApiErrorDetail(err, 'Failed to delete user'),
          variant: 'destructive',
        })
      }
    },
    [handleUnauthorized, load, prepareFocusHandoff]
  )

  const handleConfirmDeleteUser = useCallback(async () => {
    if (!pendingDeleteUser || isDeletingRef.current) return
    isDeletingRef.current = true
    setIsDeleting(true)
    try {
      await del(pendingDeleteUser.id)
    } finally {
      isDeletingRef.current = false
      setIsDeleting(false)
    }
  }, [del, pendingDeleteUser])

  const managerCount = useMemo(
    () => users.filter((u) => Boolean(u.is_manager)).length,
    [users]
  )

  if (!user || isNonManager) return null

  return (
    <div className="p-6 space-y-6">
      <h1 className="text-2xl font-bold">User Management</h1>
      {user.is_manager !== false && (
        <CreateUserForm onCreated={load} onUnauthorized={handleUnauthorized} />
      )}
      <div className="border rounded p-4 space-y-2">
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
          <ul aria-labelledby="existing-users-heading" className="space-y-2">
            {users.map((u) => {
              const isSelf =
                (typeof user.user_id === 'number' && u.id === user.user_id) ||
                u.username === user.sub
              const isLastManager = Boolean(u.is_manager) && managerCount <= 1
              const deleteDisabled = isSelf || isLastManager
              const deleteDisabledReason = isSelf
                ? 'You cannot delete your own account.'
                : isLastManager
                  ? 'At least one manager account must remain.'
                  : undefined
              return (
                <UserRow
                  key={u.id}
                  user={u}
                  onDelete={requestDeleteUser}
                  onRegisterDeleteButton={registerDeleteButton}
                  deleteDisabled={deleteDisabled}
                  deleteDisabledReason={deleteDisabledReason}
                />
              )
            })}
          </ul>
        )}
      </div>

      {pendingDeleteUser && (
        <ConfirmDialog
          open={Boolean(pendingDeleteUser)}
          title={`Delete user ${pendingDeleteUser.username}?`}
          description={`Removing "${pendingDeleteUser.username}" permanently deletes this account and revokes access to the system.`}
          confirmLabel="Delete User"
          cancelLabel="Keep User"
          confirmVariant="destructive"
          isPending={isDeleting}
          confirmButtonRef={confirmDeleteButtonRef}
          onConfirm={handleConfirmDeleteUser}
          onCancel={handleDismissDeleteModal}
        />
      )}
    </div>
  )
}
