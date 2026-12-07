'use client'
import { useAuth } from '../hooks/useAuth'
import { memo, useCallback, useEffect, useId, useRef, useState } from 'react'
import api from '../lib/api'
import { toast } from '../components/ui/use-toast'
import Input from '../components/ui/Input'
import Button from '../components/ui/Button'
import ConfirmDialog from '../components/ui/ConfirmDialog'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import { useSocket } from '../hooks/useSocket'
import { FocusHandoffHandle, useFocusHandoff } from '../hooks/useFocusHandoff'
import type { Socket } from 'socket.io-client'
import {
  hasDeleteDetail,
  parseStockDelta,
  ProductItem,
  reconcileProductsDelta,
  toProductItem,
} from '../lib/orderState'
import { getApiErrorDetail, unrefTimer } from '../types/api'

export type Product = ProductItem

const LOCAL_SOCKET_ECHO_TTL_MS = 1500

export const CreateProductForm = memo(function CreateProductForm({
  onCreated,
  onSubmitCreate,
}: {
  onCreated: (created?: unknown) => void
  onSubmitCreate?: (payload: {
    name: string
    price: number
    stock: number
  }) => Promise<void>
}) {
  const createErrorId = useId()
  const [newItem, setNewItem] = useState<{
    name: string
    price: string
    stock: string
  }>({
    name: '',
    price: '',
    stock: '',
  })
  const [nameError, setNameError] = useState<string | undefined>(undefined)
  const [createError, setCreateError] = useState<string | null>(null)

  const create = async () => {
    setCreateError(null)
    if (!newItem.name.trim()) {
      setNameError('Product name is required.')
      toast({ title: 'Name required', variant: 'destructive' })
      return
    }
    setNameError(undefined)
    const parsedPrice =
      newItem.price.trim() === '' ? 0 : parseFloat(newItem.price)
    const parsedStock =
      newItem.stock.trim() === '' ? 0 : parseInt(newItem.stock, 10)
    const payload = {
      name: newItem.name,
      price: Number.isNaN(parsedPrice) ? 0 : parsedPrice,
      stock: Number.isNaN(parsedStock) ? 0 : parsedStock,
    }
    try {
      if (onSubmitCreate) {
        await onSubmitCreate(payload)
      } else {
        const res = await api.post('/inventory', payload)
        onCreated(res?.data)
      }
      toast({ title: 'Product created', description: newItem.name })
      setNewItem({ name: '', price: '', stock: '' })
    } catch (e: unknown) {
      const detail = getApiErrorDetail(e, 'Failed to create')
      setCreateError(detail)
      toast({
        title: 'Error',
        description: detail,
        variant: 'destructive',
      })
    }
  }

  return (
    <section className="border rounded p-4 space-y-3">
      <h2 className="font-semibold text-lg">Create New Product</h2>
      <div className="grid gap-3 max-w-lg">
        <Input
          label="Name"
          placeholder="e.g. Flat White"
          value={newItem.name}
          error={nameError}
          aria-invalid={Boolean(nameError || createError) || undefined}
          aria-describedby={createError ? createErrorId : undefined}
          onChange={(e) => {
            const val = (e.target as HTMLInputElement).value
            setNewItem((prev) => ({ ...prev, name: val }))
            if (val.trim()) {
              setNameError((prev) => (prev ? undefined : prev))
            }
          }}
        />
        <Input
          label="Price"
          type="number"
          step="0.01"
          min={0}
          placeholder="e.g. 4.50"
          value={newItem.price}
          onChange={(e) =>
            setNewItem((prev) => ({
              ...prev,
              price: (e.target as HTMLInputElement).value,
            }))
          }
        />
        <Input
          label="Stock"
          type="number"
          min={0}
          placeholder="e.g. 50"
          value={newItem.stock}
          onChange={(e) =>
            setNewItem((prev) => ({
              ...prev,
              stock: (e.target as HTMLInputElement).value,
            }))
          }
        />
        <FormErrorBanner id={createErrorId} message={createError} />
        <Button variant="primary" onClick={create}>
          Add Product
        </Button>
      </div>
    </section>
  )
})

export const ProductRow = memo(function ProductRow({
  product,
  onSave,
  onDelete,
  onRegisterDeleteButton,
}: {
  product: Product
  onSave: (p: Product) => void
  onDelete: (id: number) => void
  onRegisterDeleteButton?: (id: number, el: HTMLButtonElement | null) => void
}) {
  const baseId = useId()
  const legendId = `${baseId}-legend`
  const nameLabelId = `${baseId}-name-label`
  const priceLabelId = `${baseId}-price-label`
  const stockLabelId = `${baseId}-stock-label`

  const [draft, setDraft] = useState({
    name: product.name,
    price: String(product.price),
    stock: String(product.stock),
  })
  const [nameError, setNameError] = useState<string | undefined>(undefined)

  useEffect(() => {
    setDraft({
      name: product.name,
      price: String(product.price),
      stock: String(product.stock),
    })
    setNameError((prev) => (prev ? undefined : prev))
  }, [product.name, product.price, product.stock])

  const handleSave = () => {
    if (!draft.name.trim()) {
      setNameError('Product name is required.')
      toast({ title: 'Name required', variant: 'destructive' })
      return
    }
    setNameError((prev) => (prev ? undefined : prev))
    const parsedPrice = draft.price.trim() === '' ? 0 : parseFloat(draft.price)
    const parsedStock =
      draft.stock.trim() === '' ? 0 : parseInt(draft.stock, 10)
    onSave({
      ...product,
      name: draft.name,
      price: Number.isNaN(parsedPrice) ? 0 : parsedPrice,
      stock: Number.isNaN(parsedStock) ? 0 : parsedStock,
    })
  }

  const setDeleteButtonRef = useCallback(
    (el: HTMLButtonElement | null) => {
      onRegisterDeleteButton?.(product.id, el)
    },
    [onRegisterDeleteButton, product.id]
  )

  const productLabel = product.name.trim() || `Product #${product.id}`

  return (
    <fieldset className="min-w-0 border rounded p-4 space-y-2 max-w-lg">
      <legend id={legendId} className="px-1 font-medium">
        {productLabel}
      </legend>
      <div className="grid gap-2">
        <Input
          label="Name"
          labelId={nameLabelId}
          aria-labelledby={`${legendId} ${nameLabelId}`}
          value={draft.name}
          error={nameError}
          onChange={(e) => {
            const val = (e.target as HTMLInputElement).value
            setDraft((prev) => ({ ...prev, name: val }))
            if (val.trim()) {
              setNameError((prev) => (prev ? undefined : prev))
            }
          }}
        />
        <Input
          label="Price"
          labelId={priceLabelId}
          aria-labelledby={`${legendId} ${priceLabelId}`}
          type="number"
          step="0.01"
          value={draft.price}
          onChange={(e) =>
            setDraft((prev) => ({
              ...prev,
              price: (e.target as HTMLInputElement).value,
            }))
          }
        />
        <Input
          label="Stock"
          labelId={stockLabelId}
          aria-labelledby={`${legendId} ${stockLabelId}`}
          type="number"
          value={draft.stock}
          onChange={(e) =>
            setDraft((prev) => ({
              ...prev,
              stock: (e.target as HTMLInputElement).value,
            }))
          }
        />
      </div>
      <div className="flex gap-2">
        <Button
          type="button"
          variant="primary"
          contextLabel={productLabel}
          onClick={handleSave}
        >
          Save
        </Button>
        <Button
          ref={setDeleteButtonRef}
          type="button"
          variant="destructive"
          contextLabel={productLabel}
          onClick={() => onDelete(product.id)}
        >
          Delete
        </Button>
      </div>
    </fieldset>
  )
})

export const ReadOnlyProductRow = memo(function ReadOnlyProductRow({
  product,
}: {
  product: Product
}) {
  const productLabel = product.name.trim() || `Product #${product.id}`

  return (
    <li className="flex items-center justify-between border rounded p-4 max-w-lg">
      <span className="font-medium">{productLabel}</span>
      <span className="text-sm text-gray-700">
        ${product.price.toFixed(2)} · Stock: {product.stock}
      </span>
    </li>
  )
})

export default function Inventory() {
  const user = useAuth()
  const username = user?.sub ?? null
  const [products, setProducts] = useState<Product[]>([])
  const [pendingDeleteProduct, setPendingDeleteProduct] =
    useState<Product | null>(null)
  const [isDeleting, setIsDeleting] = useState<boolean>(false)
  const [isLoading, setIsLoading] = useState<boolean>(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const requestSeqRef = useRef(0)
  const socketInstanceRef = useRef<Socket | null>(null)
  const productsRef = useRef<Product[]>(products)
  productsRef.current = products
  const productsHeadingRef = useRef<HTMLHeadingElement | null>(null)
  const deleteButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const confirmDeleteButtonRef = useRef<HTMLButtonElement>(null)
  const isDeletingRef = useRef(false)
  const activeDeleteHandoffIdsRef = useRef<Set<number>>(new Set())
  const pendingLocalStockRef = useRef<ReturnType<typeof setTimeout>[]>([])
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

  const buildDeleteFocusTargets = useCallback(
    (deletedId: number, snapshot: Product[]) => {
      const deletedIdx = snapshot.findIndex((p) => p.id === deletedId)
      const nextNeighborId =
        deletedIdx >= 0 ? snapshot[deletedIdx + 1]?.id : undefined
      const prevNeighborId =
        deletedIdx > 0 ? snapshot[deletedIdx - 1]?.id : undefined

      return () => {
        const currentProducts = productsRef.current
        const candidates: (HTMLElement | string | null | undefined)[] = []
        if (nextNeighborId !== undefined) {
          candidates.push(deleteButtonRefs.current.get(nextNeighborId))
        }
        if (deletedIdx >= 0 && currentProducts.length > 0) {
          const adjacentProduct =
            currentProducts[Math.min(deletedIdx, currentProducts.length - 1)]
          if (adjacentProduct) {
            candidates.push(deleteButtonRefs.current.get(adjacentProduct.id))
          }
        }
        if (prevNeighborId !== undefined) {
          candidates.push(deleteButtonRefs.current.get(prevNeighborId))
        }
        candidates.push(productsHeadingRef.current, '#products-heading')
        return candidates
      }
    },
    []
  )

  const load = useCallback(() => {
    const seq = ++requestSeqRef.current
    setIsLoading(true)
    setLoadError(null)
    return api
      .get('/inventory')
      .then((r) => {
        if (seq !== requestSeqRef.current) return
        if (!Array.isArray(r?.data)) {
          productsRef.current = []
          setProducts([])
          setLoadError('Invalid inventory response from server')
          setIsLoading(false)
          return
        }
        productsRef.current = r.data
        setProducts(r.data)
        setLoadError(null)
        setIsLoading(false)
      })
      .catch((err: unknown) => {
        if (seq !== requestSeqRef.current) return
        const fallback = 'Failed to load inventory'
        const detail = getApiErrorDetail(err, fallback)
        productsRef.current = []
        setProducts([])
        setLoadError(detail.trim() || fallback)
        setIsLoading(false)
      })
  }, [])

  useEffect(() => {
    if (username) load()
  }, [username, load])

  useEffect(() => {
    const activeDeletes = activeDeleteHandoffIdsRef.current
    return () => {
      activeDeletes.clear()
      pendingLocalStockRef.current.forEach((t) => clearTimeout(t))
      pendingLocalStockRef.current = []
    }
  }, [])

  const armLocalEchoToken = useCallback(
    (token: ReturnType<typeof setTimeout>) => {
      const idx = pendingLocalStockRef.current.indexOf(token)
      if (idx !== -1) {
        const expiry = setTimeout(() => {
          const expIdx = pendingLocalStockRef.current.indexOf(expiry)
          if (expIdx !== -1) pendingLocalStockRef.current.splice(expIdx, 1)
        }, LOCAL_SOCKET_ECHO_TTL_MS)
        unrefTimer(expiry)
        pendingLocalStockRef.current[idx] = expiry
      }
    },
    []
  )

  const disarmLocalEchoToken = useCallback(
    (token: ReturnType<typeof setTimeout>) => {
      const idx = pendingLocalStockRef.current.indexOf(token)
      if (idx !== -1) {
        clearTimeout(pendingLocalStockRef.current[idx])
        pendingLocalStockRef.current.splice(idx, 1)
      }
    },
    []
  )

  const applyProductsDeltaWithHandoff = useCallback(
    (delta: { updated: ProductItem[]; deleted_ids: number[] }) => {
      let remoteHandoff: FocusHandoffHandle | null = null
      for (const deletedId of delta.deleted_ids) {
        if (!activeDeleteHandoffIdsRef.current.has(deletedId)) {
          const candidateHandoff = prepareFocusHandoff(
            deleteButtonRefs.current.get(deletedId),
            buildDeleteFocusTargets(deletedId, productsRef.current)
          )
          remoteHandoff = candidateHandoff
        }
      }
      setProducts((prev) => {
        const next = reconcileProductsDelta(prev, delta)
        productsRef.current = next
        return next
      })
      remoteHandoff?.commit()
    },
    [buildDeleteFocusTargets, prepareFocusHandoff]
  )

  const handleSocket = useCallback(
    (s: Socket) => {
      socketInstanceRef.current = s
      s.on('stock_update', (payload?: unknown) => {
        const delta = parseStockDelta(payload)
        if (pendingLocalStockRef.current.length > 0) {
          const timer = pendingLocalStockRef.current.shift()
          if (timer) clearTimeout(timer)
          if (delta) {
            applyProductsDeltaWithHandoff(delta)
          }
          return
        }
        toast({ title: 'Inventory Changed' })
        if (delta) {
          applyProductsDeltaWithHandoff(delta)
          return
        }
        load()
      })
    },
    [applyProductsDeltaWithHandoff, load]
  )
  useSocket(handleSocket, Boolean(user), 'inventory')

  const createProduct = useCallback(
    async (payload: { name: string; price: number; stock: number }) => {
      const trackLocalEcho = !(
        socketInstanceRef.current?.connected && socketInstanceRef.current?.id
      )
      let stockEchoToken: ReturnType<typeof setTimeout> | null = null
      if (trackLocalEcho) {
        stockEchoToken = setTimeout(() => {}, LOCAL_SOCKET_ECHO_TTL_MS)
        clearTimeout(stockEchoToken)
        pendingLocalStockRef.current.push(stockEchoToken)
      }

      try {
        const res = await api.post('/inventory', payload)
        const created = toProductItem(res?.data)
        if (created) {
          if (stockEchoToken !== null) armLocalEchoToken(stockEchoToken)
          setLoadError(null)
          setProducts((prev) => {
            const next = reconcileProductsDelta(prev, {
              updated: [created],
              deleted_ids: [],
            })
            productsRef.current = next
            return next
          })
        } else {
          if (stockEchoToken !== null) disarmLocalEchoToken(stockEchoToken)
          load()
        }
      } catch (e) {
        if (stockEchoToken !== null) disarmLocalEchoToken(stockEchoToken)
        throw e
      }
    },
    [armLocalEchoToken, disarmLocalEchoToken, load]
  )

  const handleCreated = useCallback(
    (created?: unknown) => {
      const parsed = toProductItem(created)
      if (parsed) {
        if (!(
          socketInstanceRef.current?.connected && socketInstanceRef.current?.id
        )) {
          const expiry = setTimeout(() => {
            const idx = pendingLocalStockRef.current.indexOf(expiry)
            if (idx !== -1) pendingLocalStockRef.current.splice(idx, 1)
          }, LOCAL_SOCKET_ECHO_TTL_MS)
          unrefTimer(expiry)
          pendingLocalStockRef.current.push(expiry)
        }
        setLoadError(null)
        setProducts((prev) => {
          const next = reconcileProductsDelta(prev, {
            updated: [parsed],
            deleted_ids: [],
          })
          productsRef.current = next
          return next
        })
        return
      }
      load()
    },
    [load]
  )

  const save = useCallback(
    async (p: Product) => {
      const trackLocalEcho = !(
        socketInstanceRef.current?.connected && socketInstanceRef.current?.id
      )
      let stockEchoToken: ReturnType<typeof setTimeout> | null = null
      if (trackLocalEcho) {
        stockEchoToken = setTimeout(() => {}, LOCAL_SOCKET_ECHO_TTL_MS)
        clearTimeout(stockEchoToken)
        pendingLocalStockRef.current.push(stockEchoToken)
      }

      try {
        const res = await api.put(`/inventory/${p.id}`, p)
        const updated = toProductItem(res?.data)
        if (updated) {
          if (stockEchoToken !== null) armLocalEchoToken(stockEchoToken)
          setProducts((prev) => {
            const next = reconcileProductsDelta(prev, {
              updated: [updated],
              deleted_ids: [],
            })
            productsRef.current = next
            return next
          })
          toast({ title: 'Saved', description: updated.name })
        } else {
          if (stockEchoToken !== null) disarmLocalEchoToken(stockEchoToken)
          toast({ title: 'Saved', description: p.name })
          load()
        }
      } catch {
        if (stockEchoToken !== null) disarmLocalEchoToken(stockEchoToken)
        toast({
          title: 'Error',
          description: 'Failed to save',
          variant: 'destructive',
        })
      }
    },
    [armLocalEchoToken, disarmLocalEchoToken, load]
  )

  const requestDeleteProduct = useCallback((id: number) => {
    const target = productsRef.current.find((p) => p.id === id)
    if (target) {
      setPendingDeleteProduct(target)
    }
  }, [])

  const handleDismissDeleteModal = useCallback(() => {
    if (!isDeletingRef.current) {
      setPendingDeleteProduct(null)
    }
  }, [])

  const del = useCallback(
    async (id: number) => {
      const handoff = prepareFocusHandoff(
        confirmDeleteButtonRef.current ?? deleteButtonRefs.current.get(id),
        buildDeleteFocusTargets(id, productsRef.current)
      )
      activeDeleteHandoffIdsRef.current.add(id)
      const trackLocalEcho = !(
        socketInstanceRef.current?.connected && socketInstanceRef.current?.id
      )
      let stockEchoToken: ReturnType<typeof setTimeout> | null = null
      if (trackLocalEcho) {
        stockEchoToken = setTimeout(() => {}, LOCAL_SOCKET_ECHO_TTL_MS)
        clearTimeout(stockEchoToken)
        pendingLocalStockRef.current.push(stockEchoToken)
      }

      try {
        const res = await api.delete(`/inventory/${id}`)
        if (hasDeleteDetail(res?.data)) {
          if (stockEchoToken !== null) armLocalEchoToken(stockEchoToken)
          setProducts((prev) => {
            const next = reconcileProductsDelta(prev, {
              updated: [],
              deleted_ids: [id],
            })
            productsRef.current = next
            return next
          })
          activeDeleteHandoffIdsRef.current.delete(id)
          setPendingDeleteProduct(null)
          handoff.commit()
          toast({ title: 'Product deleted' })
        } else {
          if (stockEchoToken !== null) disarmLocalEchoToken(stockEchoToken)
          toast({ title: 'Product deleted' })
          await load()
          activeDeleteHandoffIdsRef.current.delete(id)
          setPendingDeleteProduct(null)
          handoff.commit()
        }
      } catch (e: unknown) {
        activeDeleteHandoffIdsRef.current.delete(id)
        handoff.cancel()
        setPendingDeleteProduct(null)
        if (stockEchoToken !== null) disarmLocalEchoToken(stockEchoToken)
        toast({
          title: 'Error',
          description: getApiErrorDetail(e, 'Failed to delete'),
          variant: 'destructive',
        })
      }
    },
    [
      armLocalEchoToken,
      buildDeleteFocusTargets,
      disarmLocalEchoToken,
      load,
      prepareFocusHandoff,
    ]
  )

  const handleConfirmDeleteProduct = useCallback(async () => {
    if (!pendingDeleteProduct || isDeletingRef.current) return
    isDeletingRef.current = true
    setIsDeleting(true)
    try {
      await del(pendingDeleteProduct.id)
    } finally {
      isDeletingRef.current = false
      setIsDeleting(false)
    }
  }, [del, pendingDeleteProduct])

  if (!user) return null

  const isReadOnly = user.is_manager === false

  return (
    <div className="p-6 space-y-6">
      <h1 className="text-2xl font-bold">Inventory</h1>

      {/* Create New Product */}
      {!isReadOnly && (
        <CreateProductForm
          onCreated={handleCreated}
          onSubmitCreate={createProduct}
        />
      )}

      {/* Existing Products */}
      <section className="space-y-3">
        <h2
          id="products-heading"
          ref={productsHeadingRef}
          tabIndex={-1}
          className="font-semibold text-lg"
        >
          Products
        </h2>
        {isLoading && (
          <div
            role="status"
            aria-live="polite"
            className="text-sm text-gray-700"
          >
            Loading inventory...
          </div>
        )}
        {!isLoading && loadError && <FormErrorBanner message={loadError} />}
        {!isLoading && !loadError && products.length === 0 && (
          <div
            role="status"
            aria-live="polite"
            className="text-sm text-gray-700"
          >
            No products in inventory.
          </div>
        )}
        {!loadError &&
          (isReadOnly
            ? products.length > 0 && (
                <ul aria-labelledby="products-heading" className="space-y-3">
                  {products.map((p) => (
                    <ReadOnlyProductRow key={p.id} product={p} />
                  ))}
                </ul>
              )
            : products.map((p) => (
                <ProductRow
                  key={p.id}
                  product={p}
                  onSave={save}
                  onDelete={requestDeleteProduct}
                  onRegisterDeleteButton={registerDeleteButton}
                />
              )))}
      </section>

      {pendingDeleteProduct && (
        <ConfirmDialog
          open={Boolean(pendingDeleteProduct)}
          title={`Delete ${pendingDeleteProduct.name.trim() || `Product #${pendingDeleteProduct.id}`}?`}
          description={`Removing "${pendingDeleteProduct.name.trim() || `Product #${pendingDeleteProduct.id}`}" permanently deletes it from the product catalog if it is not referenced by existing orders.`}
          confirmLabel="Delete Product"
          cancelLabel="Keep Product"
          confirmVariant="destructive"
          isPending={isDeleting}
          confirmButtonRef={confirmDeleteButtonRef}
          onConfirm={handleConfirmDeleteProduct}
          onCancel={handleDismissDeleteModal}
        />
      )}
    </div>
  )
}
