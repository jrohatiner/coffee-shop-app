'use client'
import { useAuth } from '../hooks/useAuth'
import { memo, useCallback, useEffect, useId, useRef, useState } from 'react'
import api from '../lib/api'
import { toast } from '../components/ui/use-toast'
import Input from '../components/ui/Input'
import Button from '../components/ui/Button'
import ConfirmDialog from '../components/ui/ConfirmDialog'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import PaginationControls from '../components/ui/PaginationControls'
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

export type ProductDraft = {
  name: string
  price: string
  stock: string
}

const DEFAULT_INVENTORY_PAGE_SIZE = 20
const SEARCH_DEBOUNCE_MS = 250
const EMPTY_DIRTY_DRAFT: Partial<ProductDraft> = {}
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
        const res = await api.post('/inventory/', payload)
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
    <section className="border rounded p-3 sm:p-4 flex flex-col gap-3">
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
  getInitialDraft,
  onDraftChange,
}: {
  product: Product
  onSave: (p: Product) => void | boolean | Promise<void | boolean>
  onDelete: (id: number) => void
  onRegisterDeleteButton?: (id: number, el: HTMLButtonElement | null) => void
  getInitialDraft?: (id: number) => Partial<ProductDraft> | undefined
  onDraftChange?: (id: number, draft: Partial<ProductDraft>) => void
}) {
  const baseId = useId()
  const legendId = `${baseId}-legend`
  const nameLabelId = `${baseId}-name-label`
  const priceLabelId = `${baseId}-price-label`
  const stockLabelId = `${baseId}-stock-label`

  const [trackedProductId, setTrackedProductId] = useState(product.id)
  const [dirtyDraft, setDirtyDraft] = useState<Partial<ProductDraft>>(
    () => getInitialDraft?.(product.id) ?? EMPTY_DIRTY_DRAFT
  )
  const [nameError, setNameError] = useState<string | undefined>(undefined)

  let activeDirtyDraft = dirtyDraft
  if (trackedProductId !== product.id) {
    const restored = getInitialDraft?.(product.id) ?? EMPTY_DIRTY_DRAFT
    activeDirtyDraft = restored
    setTrackedProductId(product.id)
    setDirtyDraft(restored)
    if (nameError !== undefined) {
      setNameError(undefined)
    }
  } else if (
    nameError !== undefined &&
    activeDirtyDraft.name === undefined &&
    product.name.trim().length > 0
  ) {
    setNameError(undefined)
  }

  const nameValue = activeDirtyDraft.name ?? product.name
  const priceValue = activeDirtyDraft.price ?? String(product.price)
  const stockValue = activeDirtyDraft.stock ?? String(product.stock)

  const handleSave = async () => {
    if (!nameValue.trim()) {
      setNameError('Product name is required.')
      toast({ title: 'Name required', variant: 'destructive' })
      return
    }
    setNameError((prev) => (prev ? undefined : prev))
    const parsedPrice = priceValue.trim() === '' ? 0 : parseFloat(priceValue)
    const parsedStock = stockValue.trim() === '' ? 0 : parseInt(stockValue, 10)
    const submittedDraft = activeDirtyDraft

    try {
      const saveResult = await onSave({
        ...product,
        name: nameValue,
        price: Number.isNaN(parsedPrice) ? 0 : parsedPrice,
        stock: Number.isNaN(parsedStock) ? 0 : parsedStock,
      })
      if (saveResult === false) {
        return
      }
      setDirtyDraft((prev) => {
        if (Object.keys(prev).length === 0) {
          return prev
        }
        const next: Partial<ProductDraft> = {}
        if (prev.name !== undefined && prev.name !== submittedDraft.name) {
          next.name = prev.name
        }
        if (prev.price !== undefined && prev.price !== submittedDraft.price) {
          next.price = prev.price
        }
        if (prev.stock !== undefined && prev.stock !== submittedDraft.stock) {
          next.stock = prev.stock
        }
        onDraftChange?.(product.id, next)
        return Object.keys(next).length === 0 ? EMPTY_DIRTY_DRAFT : next
      })
    } catch {
      // Preserve unsaved draft fields if onSave rejects
    }
  }

  const setDeleteButtonRef = useCallback(
    (el: HTMLButtonElement | null) => {
      onRegisterDeleteButton?.(product.id, el)
    },
    [onRegisterDeleteButton, product.id]
  )

  const productLabel = product.name.trim() || `Product #${product.id}`

  return (
    <fieldset className="min-w-0 border rounded p-3 sm:p-4 grid gap-2 max-w-lg">
      <legend id={legendId} className="px-1 font-medium break-words">
        {productLabel}
      </legend>
      <div className="grid gap-2">
        <Input
          label="Name"
          labelId={nameLabelId}
          aria-labelledby={`${legendId} ${nameLabelId}`}
          value={nameValue}
          error={nameError}
          onChange={(e) => {
            const val = (e.target as HTMLInputElement).value
            setDirtyDraft((prev) => {
              const next: Partial<ProductDraft> = { ...prev }
              if (val === product.name) {
                delete next.name
              } else {
                next.name = val
              }
              onDraftChange?.(product.id, next)
              return Object.keys(next).length === 0 ? EMPTY_DIRTY_DRAFT : next
            })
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
          value={priceValue}
          onChange={(e) => {
            const val = (e.target as HTMLInputElement).value
            setDirtyDraft((prev) => {
              const next: Partial<ProductDraft> = { ...prev }
              if (val === String(product.price)) {
                delete next.price
              } else {
                next.price = val
              }
              onDraftChange?.(product.id, next)
              return Object.keys(next).length === 0 ? EMPTY_DIRTY_DRAFT : next
            })
          }}
        />
        <Input
          label="Stock"
          labelId={stockLabelId}
          aria-labelledby={`${legendId} ${stockLabelId}`}
          type="number"
          value={stockValue}
          onChange={(e) => {
            const val = (e.target as HTMLInputElement).value
            setDirtyDraft((prev) => {
              const next: Partial<ProductDraft> = { ...prev }
              if (val === String(product.stock)) {
                delete next.stock
              } else {
                next.stock = val
              }
              onDraftChange?.(product.id, next)
              return Object.keys(next).length === 0 ? EMPTY_DIRTY_DRAFT : next
            })
          }}
        />
      </div>
      <div className="flex flex-wrap gap-2">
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
    <li className="flex flex-wrap items-center justify-between gap-2 border rounded p-3 sm:p-4 max-w-lg">
      <span className="font-medium min-w-0 break-words">{productLabel}</span>
      <span className="text-sm text-gray-700 break-words">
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
  const [page, setPage] = useState<number>(1)
  const [hasMore, setHasMore] = useState<boolean>(false)
  const [searchInput, setSearchInput] = useState<string>('')
  const [searchQuery, setSearchQuery] = useState<string>('')
  const pageSize = DEFAULT_INVENTORY_PAGE_SIZE
  const requestSeqRef = useRef(0)
  const socketInstanceRef = useRef<Socket | null>(null)
  const productsRef = useRef<Product[]>(products)
  productsRef.current = products
  const viewStateRef = useRef({ page, hasMore })
  viewStateRef.current = { page, hasMore }
  const draftsRef = useRef<Map<number, Partial<ProductDraft>>>(new Map())
  const productsHeadingRef = useRef<HTMLHeadingElement | null>(null)
  const prevPageButtonRef = useRef<HTMLButtonElement>(null)
  const nextPageButtonRef = useRef<HTMLButtonElement>(null)
  const clearSearchButtonRef = useRef<HTMLButtonElement>(null)
  const paginationHandoffRef = useRef<FocusHandoffHandle | null>(null)
  const deleteButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const confirmDeleteButtonRef = useRef<HTMLButtonElement>(null)
  const isDeletingRef = useRef(false)
  const activeDeleteHandoffIdsRef = useRef<Set<number>>(new Set())
  const pendingLocalStockRef = useRef<ReturnType<typeof setTimeout>[]>([])
  const { prepareFocusHandoff, handoffFocus } = useFocusHandoff()

  const getInitialDraft = useCallback(
    (id: number): Partial<ProductDraft> | undefined =>
      draftsRef.current.get(id),
    []
  )

  const handleDraftChange = useCallback(
    (id: number, nextDraft: Partial<ProductDraft>) => {
      if (Object.keys(nextDraft).length === 0) {
        draftsRef.current.delete(id)
      } else {
        draftsRef.current.set(id, nextDraft)
      }
    },
    []
  )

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
    const params: Record<string, string | number> = {
      limit: pageSize,
      offset: (page - 1) * pageSize,
    }
    if (searchQuery) {
      params.q = searchQuery
    }
    return api
      .get('/inventory/', { params })
      .then((r) => {
        if (seq !== requestSeqRef.current) return
        if (!Array.isArray(r?.data)) {
          productsRef.current = []
          setProducts([])
          setHasMore(false)
          setLoadError('Invalid inventory response from server')
          setIsLoading(false)
          if (paginationHandoffRef.current) {
            paginationHandoffRef.current.commit()
            paginationHandoffRef.current = null
          }
          return
        }
        const loadedProducts: Product[] = r.data
        const headerHasMore = r.headers?.['x-has-more']
        const more =
          headerHasMore !== undefined
            ? String(headerHasMore).toLowerCase() === 'true'
            : loadedProducts.length === pageSize
        productsRef.current = loadedProducts
        setProducts(loadedProducts)
        setHasMore(more)
        setLoadError(null)
        setIsLoading(false)
        if (paginationHandoffRef.current) {
          paginationHandoffRef.current.commit()
          paginationHandoffRef.current = null
        }
      })
      .catch((err: unknown) => {
        if (seq !== requestSeqRef.current) return
        const fallback = 'Failed to load inventory'
        const detail = getApiErrorDetail(err, fallback)
        productsRef.current = []
        setProducts([])
        setHasMore(false)
        setLoadError(detail.trim() || fallback)
        setIsLoading(false)
        if (paginationHandoffRef.current) {
          paginationHandoffRef.current.commit()
          paginationHandoffRef.current = null
        }
      })
  }, [page, pageSize, searchQuery])

  useEffect(() => {
    const trimmed = searchInput.trim()
    if (trimmed === searchQuery) return
    const timer = setTimeout(() => {
      paginationHandoffRef.current?.cancel()
      paginationHandoffRef.current = null
      setSearchQuery(trimmed)
      setPage(1)
    }, SEARCH_DEBOUNCE_MS)
    unrefTimer(timer)
    return () => clearTimeout(timer)
  }, [searchInput, searchQuery])

  useEffect(() => {
    if (username) load()
  }, [username, load])

  useEffect(() => {
    const activeDeletes = activeDeleteHandoffIdsRef.current
    const draftsMap = draftsRef.current
    return () => {
      paginationHandoffRef.current?.cancel()
      paginationHandoffRef.current = null
      activeDeletes.clear()
      draftsMap.clear()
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
        draftsRef.current.delete(deletedId)
        if (!activeDeleteHandoffIdsRef.current.has(deletedId)) {
          const candidateHandoff = prepareFocusHandoff(
            deleteButtonRefs.current.get(deletedId),
            buildDeleteFocusTargets(deletedId, productsRef.current)
          )
          remoteHandoff = candidateHandoff
        }
      }
      let becameEmptyNonFirstPage = false
      setProducts((prev) => {
        const next = reconcileProductsDelta(prev, delta, {
          appendUnseen: false,
        })
        productsRef.current = next
        if (next.length === 0 && viewStateRef.current.page > 1) {
          becameEmptyNonFirstPage = true
        }
        return next
      })
      if (becameEmptyNonFirstPage) {
        setPage((p) => Math.max(1, p - 1))
      }
      remoteHandoff?.commit()
    },
    [buildDeleteFocusTargets, prepareFocusHandoff]
  )

  const loadRef = useRef(load)
  loadRef.current = load
  const applyProductsDeltaWithHandoffRef = useRef(applyProductsDeltaWithHandoff)
  applyProductsDeltaWithHandoffRef.current = applyProductsDeltaWithHandoff

  const handleSocket = useCallback((s: Socket) => {
    socketInstanceRef.current = s
    const handleStockUpdate = (payload?: unknown) => {
      const delta = parseStockDelta(payload)
      if (pendingLocalStockRef.current.length > 0) {
        const timer = pendingLocalStockRef.current.shift()
        if (timer) clearTimeout(timer)
        if (delta) {
          applyProductsDeltaWithHandoffRef.current(delta)
        }
        return
      }
      toast({ title: 'Inventory Changed' })
      if (delta) {
        applyProductsDeltaWithHandoffRef.current(delta)
        return
      }
      loadRef.current()
    }

    s.on('stock_update', handleStockUpdate)

    return () => {
      if (typeof s.off === 'function') {
        s.off('stock_update', handleStockUpdate)
      } else if (
        typeof (s as unknown as { removeListener?: unknown }).removeListener ===
        'function'
      ) {
        ;(
          s as unknown as {
            removeListener: (
              ev: string,
              fn: (...args: unknown[]) => void
            ) => void
          }
        ).removeListener('stock_update', handleStockUpdate)
      }
      if (socketInstanceRef.current === s) {
        socketInstanceRef.current = null
      }
    }
  }, [])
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
        const res = await api.post('/inventory/', payload)
        const created = toProductItem(res?.data)
        if (created) {
          if (stockEchoToken !== null) armLocalEchoToken(stockEchoToken)
          setLoadError(null)
        } else {
          if (stockEchoToken !== null) disarmLocalEchoToken(stockEchoToken)
        }
        await load()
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
      }
      load()
    },
    [load]
  )

  const save = useCallback(
    async (p: Product): Promise<boolean> => {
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
        draftsRef.current.delete(p.id)
        if (updated) {
          if (stockEchoToken !== null) armLocalEchoToken(stockEchoToken)
          setProducts((prev) => {
            const next = reconcileProductsDelta(
              prev,
              {
                updated: [updated],
                deleted_ids: [],
              },
              { appendUnseen: false }
            )
            productsRef.current = next
            return next
          })
          toast({ title: 'Saved', description: updated.name })
        } else {
          if (stockEchoToken !== null) disarmLocalEchoToken(stockEchoToken)
          toast({ title: 'Saved', description: p.name })
          await load()
        }
        return true
      } catch {
        if (stockEchoToken !== null) disarmLocalEchoToken(stockEchoToken)
        toast({
          title: 'Error',
          description: 'Failed to save',
          variant: 'destructive',
        })
        return false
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
        draftsRef.current.delete(id)
        if (hasDeleteDetail(res?.data)) {
          if (stockEchoToken !== null) armLocalEchoToken(stockEchoToken)
          let becameEmptyNonFirstPage = false
          setProducts((prev) => {
            const next = reconcileProductsDelta(
              prev,
              {
                updated: [],
                deleted_ids: [id],
              },
              { appendUnseen: false }
            )
            productsRef.current = next
            if (next.length === 0 && viewStateRef.current.page > 1) {
              becameEmptyNonFirstPage = true
            }
            return next
          })
          activeDeleteHandoffIdsRef.current.delete(id)
          setPendingDeleteProduct(null)
          if (becameEmptyNonFirstPage) {
            setPage((p) => Math.max(1, p - 1))
          }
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
  const handleClearSearch = useCallback(() => {
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = null
    handoffFocus(clearSearchButtonRef, '#inventory-search')
    setSearchInput('')
    setSearchQuery('')
    setPage(1)
  }, [handoffFocus])

  const handlePrevPage = useCallback(() => {
    if (viewStateRef.current.page <= 1) return
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = prepareFocusHandoff(
      prevPageButtonRef,
      () => [nextPageButtonRef, productsHeadingRef, '#products-heading']
    )
    setPage((prev) => Math.max(1, prev - 1))
  }, [prepareFocusHandoff])

  const handleNextPage = useCallback(() => {
    if (!viewStateRef.current.hasMore) return
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = prepareFocusHandoff(
      nextPageButtonRef,
      () => [prevPageButtonRef, productsHeadingRef, '#products-heading']
    )
    setPage((prev) => prev + 1)
  }, [prepareFocusHandoff])

  if (!user) return null

  const isReadOnly = user.is_manager === false

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-bold">Inventory</h1>

      {/* Create New Product */}
      {!isReadOnly && (
        <CreateProductForm
          onCreated={handleCreated}
          onSubmitCreate={createProduct}
        />
      )}

      {/* Existing Products */}
      <section className="flex flex-col gap-3">
        <h2
          id="products-heading"
          ref={productsHeadingRef}
          tabIndex={-1}
          className="font-semibold text-lg"
        >
          Products
        </h2>
        <div className="flex flex-wrap items-end gap-2 max-w-lg">
          <div className="flex-1 min-w-[200px]">
            <Input
              id="inventory-search"
              label="Search products"
              type="search"
              placeholder="Search by product name..."
              value={searchInput}
              onChange={(e) =>
                setSearchInput((e.target as HTMLInputElement).value)
              }
            />
          </div>
          {searchInput.length > 0 && (
            <Button
              ref={clearSearchButtonRef}
              type="button"
              onClick={handleClearSearch}
            >
              Clear search
            </Button>
          )}
        </div>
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
            {searchQuery
              ? 'No products match your search.'
              : 'No products in inventory.'}
          </div>
        )}
        {!loadError &&
          (isReadOnly
            ? products.length > 0 && (
                <ul
                  aria-labelledby="products-heading"
                  className="flex flex-col gap-3"
                >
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
                  getInitialDraft={getInitialDraft}
                  onDraftChange={handleDraftChange}
                />
              )))}
        {!loadError && (products.length > 0 || page > 1 || hasMore) && (
          <div className="max-w-lg">
            <PaginationControls
              page={page}
              itemCount={products.length}
              singularLabel="product"
              pluralLabel="products"
              hasMore={hasMore}
              onPrevPage={handlePrevPage}
              onNextPage={handleNextPage}
              prevButtonRef={prevPageButtonRef}
              nextButtonRef={nextPageButtonRef}
              announceStatus
            />
          </div>
        )}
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
