'use client'
import { useRouter } from 'next/router'
import { useAuth } from '../hooks/useAuth'
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import api from '../lib/api'
import Input from '../components/ui/Input'
import Button from '../components/ui/Button'
import { toast } from '../components/ui/use-toast'
import type { UserOut } from '../types/api'

export type UserItem = UserOut

export const CreateUserForm = memo(function CreateUserForm({
  onCreated,
}: {
  onCreated: () => void
}) {
  const [form, setForm] = useState({
    username: '',
    password: '',
    is_manager: false,
  })

  const create = async () => {
    try {
      await api.post('/users', form)
      toast({ title: 'User created', description: form.username })
      setForm({ username: '', password: '', is_manager: false })
      onCreated()
    } catch {
      toast({
        title: 'Error',
        description: 'Failed to create',
        variant: 'destructive',
      })
    }
  }

  return (
    <div className="border rounded p-4 space-y-3">
      <h2 className="font-semibold">Create</h2>
      <Input
        label="Username"
        value={form.username}
        onChange={(e) =>
          setForm((prev) => ({
            ...prev,
            username: (e.target as HTMLInputElement).value,
          }))
        }
      />
      <Input
        label="Password"
        type="password"
        autoComplete="new-password"
        value={form.password}
        onChange={(e) =>
          setForm((prev) => ({
            ...prev,
            password: (e.target as HTMLInputElement).value,
          }))
        }
      />
      <label className="flex items-center gap-2">
        <input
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
      <Button onClick={create}>Create User</Button>
    </div>
  )
})

export const UserRow = memo(function UserRow({
  user,
  onDelete,
}: {
  user: UserItem
  onDelete: (id: number) => void
}) {
  return (
    <li className="flex justify-between items-center">
      <span>
        {user.username} {user.is_manager ? '(Manager)' : ''}
      </span>
      <Button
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
  const [users, setUsers] = useState<UserItem[]>([])

  const load = useCallback(() => {
    api
      .get('/users')
      .then((r) => setUsers(r.data))
      .catch(() =>
        toast({
          title: 'Error',
          description: 'Manager only',
          variant: 'destructive',
        })
      )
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
    if (user && !isNonManager) load()
  }, [user, isNonManager, load])

  const del = useCallback(
    async (id: number) => {
      try {
        await api.delete(`/users/${id}`)
        toast({ title: 'User deleted' })
        load()
      } catch {
        toast({
          title: 'Error',
          description: 'Failed to delete',
          variant: 'destructive',
        })
      }
    },
    [load]
  )

  if (!user || isNonManager) return null

  return (
    <div className="p-6 space-y-6">
      <h1 className="text-2xl font-bold">User Management</h1>
      {user.is_manager !== false && <CreateUserForm onCreated={load} />}
      <div className="border rounded p-4 space-y-2">
        <h2 id="existing-users-heading" className="font-semibold">
          Existing
        </h2>
        <ul aria-labelledby="existing-users-heading" className="space-y-2">
          {users.map((u) => (
            <UserRow key={u.id} user={u} onDelete={del} />
          ))}
        </ul>
      </div>
    </div>
  )
}
