'use client'
import { useRouter } from 'next/router'
import { useAuth } from '../hooks/useAuth'
import {
  memo,
  RefObject,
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
import { FocusHandoffHandle, useFocusHandoff } from '../hooks/useFocusHandoff'
import { useSubmitGuard } from '../hooks/useSubmitGuard'
import {
  getApiErrorDetail,
  getApiErrorStatus,
  type UserOut,
} from '../types/api'

export type UserItem = UserOut

const DEFAULT_PAGE_SIZE = 20

export function toUserItem(raw: unknown): UserItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const record = raw as Record<string, unknown>
  if (typeof record.id !== 'number' || !Number.isFinite(record.id)) {
    return null
  }
  if (typeof record.username !== 'string' || !record.username.trim()) {
    return null
  }
  if (
    record.is_manager !== undefined &&
    record.is_manager !== null &&
    typeof record.is_manager !== 'boolean'
  ) {
    return null
  }
  return {
    id: record.id,
    username: record.username,
    is_manager: Boolean(record.is_manager),
  }
}

export const CreateUserForm = memo(function CreateUserForm({
  onCreated,
  onUnauthorized,
}: {
  onCreated: (created?: unknown) => void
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
  const { isSubmitting, run } = useSubmitGuard()

  const create = () => {
    return run(async () => {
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
        const res = await api.post('/users/', form)
        setCreateError(null)
        toast({ title: 'User created', description: form.username })
        setForm({ username: '', password: '', is_manager: false })
        onCreated(res?.data)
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
    })
  }

  return (
    <div className="border rounded p-3 sm:p-4 flex flex-col gap-3 max-w-lg">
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
        className="flex items-center gap-2 text-sm font-medium text-ink-secondary"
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
      <Button
        variant="primary"
        className="self-start"
        isLoading={isSubmitting}
        loadingText="Creating User..."
        onClick={create}
      >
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
    <li className="flex flex-wrap justify-between items-center gap-2">
      <span className="min-w-0 break-words">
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

export const UsersPagination = memo(function UsersPagination({
  page,
  usersCount,
  hasMore,
  onPrevPage,
  onNextPage,
  prevButtonRef,
  nextButtonRef,
}: {
  page: number
  usersCount: number
  hasMore: boolean
  onPrevPage: () => void
  onNextPage: () => void
  prevButtonRef?: RefObject<HTMLButtonElement>
  nextButtonRef?: RefObject<HTMLButtonElement>
}) {
  return (
    <div className="flex items-center justify-between pt-2">
      <div role="status" aria-live="polite" className="text-sm text-gray-700">
        Page {page} · Showing {usersCount} {usersCount === 1 ? 'user' : 'users'}
      </div>
      <div className="flex items-center gap-2">
        <Button
          ref={prevButtonRef}
          disabled={page <= 1}
          className="disabled:opacity-50 disabled:pointer-events-none"
          onClick={onPrevPage}
        >
          Previous
        </Button>
        <Button
          ref={nextButtonRef}
          disabled={!hasMore}
          className="disabled:opacity-50 disabled:pointer-events-none"
          onClick={onNextPage}
        >
          Next
        </Button>
      </div>
    </div>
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
  const [pagination, setPagination] = useState<{
    page: number
    cursorStack: (string | null)[]
  }>({ page: 1, cursorStack: [null] })
  const page = pagination.page
  const currentCursor = pagination.cursorStack[page - 1] ?? null
  const [pageSize] = useState<number>(DEFAULT_PAGE_SIZE)
  const [hasMore, setHasMore] = useState<boolean>(false)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const requestSeqRef = useRef(0)
  const isAdvancingPageRef = useRef(false)
  const usersRef = useRef<UserItem[]>(users)
  usersRef.current = users
  const viewStateRef = useRef({ page, pageSize, hasMore, nextCursor })
  viewStateRef.current = { page, pageSize, hasMore, nextCursor }
  const existingUsersHeadingRef = useRef<HTMLHeadingElement | null>(null)
  const prevPageButtonRef = useRef<HTMLButtonElement>(null)
  const nextPageButtonRef = useRef<HTMLButtonElement>(null)
  const paginationHandoffRef = useRef<FocusHandoffHandle | null>(null)
  const deleteButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const confirmDeleteButtonRef = useRef<HTMLButtonElement>(null)
  const isDeletingRef = useRef(false)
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

  const load = useCallback(
    (preserveError = false) => {
      const seq = ++requestSeqRef.current
      setIsLoading(true)
      if (!preserveError) {
        setLoadError(null)
      }
      const params: Record<string, string | number> = {
        limit: pageSize,
      }
      if (currentCursor) params.cursor = currentCursor
      return api
        .get('/users/', { params })
        .then((r) => {
          if (seq !== requestSeqRef.current) return
          if (!Array.isArray(r?.data)) {
            usersRef.current = []
            setUsers([])
            viewStateRef.current = {
              page,
              pageSize,
              hasMore: false,
              nextCursor: null,
            }
            setHasMore(false)
            setNextCursor(null)
            setLoadError('Invalid users response from server')
            setIsLoading(false)
            if (paginationHandoffRef.current) {
              paginationHandoffRef.current.commit()
              paginationHandoffRef.current = null
            }
            return
          }
          const data: UserItem[] = r.data
          usersRef.current = data
          setUsers(data)
          setLoadError(null)
          const headerHasMore =
            r.headers?.['x-has-more'] ?? r.headers?.['X-Has-More']
          const headerNextCursor =
            r.headers?.['x-next-cursor'] ?? r.headers?.['X-Next-Cursor']
          const more =
            headerHasMore !== undefined
              ? String(headerHasMore).toLowerCase() === 'true'
              : data.length === pageSize
          const resolvedNextCursor =
            more &&
            typeof headerNextCursor === 'string' &&
            headerNextCursor.length > 0
              ? headerNextCursor
              : null
          viewStateRef.current = {
            page,
            pageSize,
            hasMore: more,
            nextCursor: resolvedNextCursor,
          }
          setHasMore(more)
          setNextCursor(resolvedNextCursor)
          setIsLoading(false)
          if (paginationHandoffRef.current) {
            paginationHandoffRef.current.commit()
            paginationHandoffRef.current = null
          }
        })
        .catch((err: unknown) => {
          if (seq !== requestSeqRef.current) return
          if (getApiErrorStatus(err) === 401) {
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
          viewStateRef.current = {
            page,
            pageSize,
            hasMore: false,
            nextCursor: null,
          }
          setHasMore(false)
          setNextCursor(null)
          setLoadError(detail)
          setIsLoading(false)
          if (paginationHandoffRef.current) {
            paginationHandoffRef.current.commit()
            paginationHandoffRef.current = null
          }
          toast({
            title: 'Error',
            description: detail,
            variant: 'destructive',
          })
        })
    },
    [page, currentCursor, pageSize]
  )

  const handleRetryLoad = useCallback(() => {
    load(true)
  }, [load])

  const loadRef = useRef(load)
  loadRef.current = load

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

  useEffect(() => {
    return () => {
      paginationHandoffRef.current?.cancel()
      paginationHandoffRef.current = null
    }
  }, [])

  const handleCreated = useCallback((created?: unknown) => {
    const parsed = toUserItem(created)
    if (!parsed) {
      loadRef.current()
      return
    }
    setLoadError(null)
    const { pageSize: currentPageSize, hasMore: currentHasMore } =
      viewStateRef.current
    const currentUsers = usersRef.current
    const existingIndex = currentUsers.findIndex((u) => u.id === parsed.id)
    if (existingIndex !== -1) {
      setUsers((prev) => {
        const idx = prev.findIndex((u) => u.id === parsed.id)
        if (idx === -1) return prev
        const existing = prev[idx]
        if (
          existing.username === parsed.username &&
          Boolean(existing.is_manager) === Boolean(parsed.is_manager)
        ) {
          return prev
        }
        const next = [...prev]
        next[idx] = parsed
        usersRef.current = next
        return next
      })
      return
    }
    if (!currentHasMore && currentUsers.length < currentPageSize) {
      setUsers((prev) => {
        if (prev.some((u) => u.id === parsed.id)) return prev
        if (
          viewStateRef.current.hasMore ||
          prev.length >= viewStateRef.current.pageSize
        ) {
          return prev
        }
        const next = [...prev, parsed]
        usersRef.current = next
        return next
      })
      return
    }
    if (!currentHasMore) {
      viewStateRef.current = { ...viewStateRef.current, hasMore: true }
      setHasMore(true)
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
          if (currentUsers.length > 0) {
            const lastUser = currentUsers[currentUsers.length - 1]
            if (lastUser) {
              candidates.push(deleteButtonRefs.current.get(lastUser.id))
            }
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
        setPendingDeleteUser(null)
        const remaining = usersRef.current.filter((u) => u.id !== id)
        if (remaining.length === 0 && viewStateRef.current.page > 1) {
          paginationHandoffRef.current?.cancel()
          paginationHandoffRef.current = handoff
          usersRef.current = []
          setUsers([])
          setPagination((prev) => {
            const prevPage = Math.max(1, prev.page - 1)
            viewStateRef.current = {
              ...viewStateRef.current,
              page: prevPage,
              nextCursor: null,
            }
            return {
              page: prevPage,
              cursorStack: prev.cursorStack.slice(0, prevPage),
            }
          })
          setNextCursor(null)
          return
        }
        if (remaining.length === 0 && viewStateRef.current.hasMore) {
          await loadRef.current()
          handoff.commit()
          return
        }
        setUsers((prev) => {
          if (!prev.some((u) => u.id === id)) {
            return prev
          }
          const next = prev.filter((u) => u.id !== id)
          usersRef.current = next
          return next
        })
        handoff.commit()
      } catch (err: unknown) {
        handoff.cancel()
        setPendingDeleteUser(null)
        if (getApiErrorStatus(err) === 401) {
          return
        }
        toast({
          title: 'Error',
          description: getApiErrorDetail(err, 'Failed to delete user'),
          variant: 'destructive',
        })
      }
    },
    [prepareFocusHandoff]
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

  const handlePrevPage = useCallback(() => {
    if (viewStateRef.current.page <= 1) return
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = prepareFocusHandoff(
      prevPageButtonRef,
      () => [
        nextPageButtonRef,
        existingUsersHeadingRef,
        '#existing-users-heading',
      ]
    )
    setPagination((prev) => {
      const nextPage = Math.max(1, prev.page - 1)
      viewStateRef.current = { ...viewStateRef.current, page: nextPage }
      return {
        page: nextPage,
        cursorStack: prev.cursorStack.slice(0, nextPage),
      }
    })
  }, [prepareFocusHandoff])

  const handleNextPage = useCallback(async () => {
    if (!viewStateRef.current.hasMore || isAdvancingPageRef.current) return
    let cursorToUse = viewStateRef.current.nextCursor
    if (!cursorToUse) {
      isAdvancingPageRef.current = true
      try {
        await loadRef.current()
        cursorToUse = viewStateRef.current.nextCursor
      } finally {
        isAdvancingPageRef.current = false
      }
      if (!viewStateRef.current.hasMore || !cursorToUse) return
    }
    const resolvedCursor = cursorToUse
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = prepareFocusHandoff(
      nextPageButtonRef,
      () => [
        prevPageButtonRef,
        existingUsersHeadingRef,
        '#existing-users-heading',
      ]
    )
    setPagination((prev) => {
      const nextPage = prev.page + 1
      viewStateRef.current = { ...viewStateRef.current, page: nextPage }
      return {
        page: nextPage,
        cursorStack: [...prev.cursorStack.slice(0, prev.page), resolvedCursor],
      }
    })
  }, [prepareFocusHandoff])

  if (!user || isNonManager) return null

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-bold">User Management</h1>
      {user.is_manager !== false && (
        <CreateUserForm onCreated={handleCreated} />
      )}
      <div className="border rounded p-3 sm:p-4 flex flex-col gap-2">
        <h2
          id="existing-users-heading"
          ref={existingUsersHeadingRef}
          tabIndex={-1}
          className="font-semibold"
        >
          Existing
        </h2>
        {isLoading && !loadError && (
          <div
            role="status"
            aria-live="polite"
            className="text-sm text-gray-700"
          >
            Loading users...
          </div>
        )}
        {loadError && (
          <FormErrorBanner
            id="users-access-error"
            message={loadError}
            onRetry={handleRetryLoad}
            isRetrying={isLoading}
          />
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
        <UsersPagination
          page={page}
          usersCount={users.length}
          hasMore={hasMore}
          onPrevPage={handlePrevPage}
          onNextPage={handleNextPage}
          prevButtonRef={prevPageButtonRef}
          nextButtonRef={nextPageButtonRef}
        />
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
