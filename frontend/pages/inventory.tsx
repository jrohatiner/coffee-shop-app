'use client'
import { useAuth } from '../hooks/useAuth'
import { memo, useCallback, useEffect, useId, useRef, useState } from 'react'
import api from '../lib/api'
import { toast } from '../components/ui/use-toast'
import Input from '../components/ui/Input'
import Button from '../components/ui/Button'
import ConfirmDialog from '../components/ui/ConfirmDialog'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import LiveSyncBanner from '../components/LiveSyncBanner'
import PaginationControls from '../components/ui/PaginationControls'
import {
  detachSocketListener,
  SocketConnectionStatus,
  useSocket,
  useSocketStatus,
} from '../hooks/useSocket'
import {
  shouldTrackLocalEcho,
  useLocalEchoSuppression,
} from '../hooks/useLocalEchoSuppression'
import { useSubmitGuard } from '../hooks/useSubmitGuard'
import { isCanceledRequest, useLatestRequest } from '../hooks/useLatestRequest'
import { FocusHandoffHandle, useFocusHandoff } from '../hooks/useFocusHandoff'
import type { Socket } from 'socket.io-client'
import {
  hasDeleteDetail,
  parseStockDelta,
  ProductItem,
  reconcileProductsDelta,
  toProductItem,
} from '../lib/orderState'
import { validatePrice, validateStock } from '../lib/validation'
import { getApiErrorDetail, getApiErrorStatus, unrefTimer } from '../types/api'

export type Product = ProductItem

export type ProductDraft = {
  name: string
  price: string
  stock: string
}

const DEFAULT_INVENTORY_PAGE_SIZE = 20
const SEARCH_DEBOUNCE_MS = 250
const EMPTY_DIRTY_DRAFT: Partial<ProductDraft> = {}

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
  const [priceError, setPriceError] = useState<string | undefined>(undefined)
  const [stockError, setStockError] = useState<string | undefined>(undefined)
  const [createError, setCreateError] = useState<string | null>(null)
  const { isSubmitting, run } = useSubmitGuard()

  const create = () => {
    return run(async () => {
      setCreateError(null)
      const nextNameError = !newItem.name.trim()
        ? 'Product name is required.'
        : undefined
      const priceValidation = validatePrice(newItem.price)
      const stockValidation = validateStock(newItem.stock)

      setNameError(nextNameError)
      setPriceError(priceValidation.valid ? undefined : priceValidation.error)
      setStockError(stockValidation.valid ? undefined : stockValidation.error)

      if (nextNameError || !priceValidation.valid || !stockValidation.valid) {
        if (nextNameError && priceValidation.valid && stockValidation.valid) {
          toast({ title: 'Name required', variant: 'destructive' })
        } else {
          toast({
            title: 'Invalid product details',
            description:
              nextNameError ?? priceValidation.error ?? stockValidation.error,
            variant: 'destructive',
          })
        }
        return
      }

      const payload = {
        name: newItem.name,
        price: priceValidation.value,
        stock: stockValidation.value,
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
        setNameError(undefined)
        setPriceError(undefined)
        setStockError(undefined)
      } catch (e: unknown) {
        const detail = getApiErrorDetail(e, 'Failed to create')
        setCreateError(detail)
        toast({
          title: 'Error',
          description: detail,
          variant: 'destructive',
        })
      }
    })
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
          error={priceError}
          onChange={(e) => {
            const val = (e.target as HTMLInputElement).value
            setNewItem((prev) => ({ ...prev, price: val }))
            if (priceError && validatePrice(val).valid) {
              setPriceError(undefined)
            }
          }}
        />
        <Input
          label="Stock"
          type="number"
          min={0}
          placeholder="e.g. 50"
          value={newItem.stock}
          error={stockError}
          onChange={(e) => {
            const val = (e.target as HTMLInputElement).value
            setNewItem((prev) => ({ ...prev, stock: val }))
            if (stockError && validateStock(val).valid) {
              setStockError(undefined)
            }
          }}
        />
        <FormErrorBanner id={createErrorId} message={createError} />
        <Button
          variant="primary"
          className="self-start"
          isLoading={isSubmitting}
          loadingText="Adding Product..."
          onClick={create}
        >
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
  const [priceError, setPriceError] = useState<string | undefined>(undefined)
  const [stockError, setStockError] = useState<string | undefined>(undefined)
  const { isSubmitting, run } = useSubmitGuard()

  let activeDirtyDraft = dirtyDraft
  if (trackedProductId !== product.id) {
    const restored = getInitialDraft?.(product.id) ?? EMPTY_DIRTY_DRAFT
    activeDirtyDraft = restored
    setTrackedProductId(product.id)
    setDirtyDraft(restored)
    if (nameError !== undefined) {
      setNameError(undefined)
    }
    if (priceError !== undefined) {
      setPriceError(undefined)
    }
    if (stockError !== undefined) {
      setStockError(undefined)
    }
  } else {
    if (
      nameError !== undefined &&
      activeDirtyDraft.name === undefined &&
      product.name.trim().length > 0
    ) {
      setNameError(undefined)
    }
    if (
      priceError !== undefined &&
      activeDirtyDraft.price === undefined &&
      validatePrice(String(product.price)).valid
    ) {
      setPriceError(undefined)
    }
    if (
      stockError !== undefined &&
      activeDirtyDraft.stock === undefined &&
      validateStock(String(product.stock)).valid
    ) {
      setStockError(undefined)
    }
  }

  const nameValue = activeDirtyDraft.name ?? product.name
  const priceValue = activeDirtyDraft.price ?? String(product.price)
  const stockValue = activeDirtyDraft.stock ?? String(product.stock)

  const handleSave = () => {
    return run(async () => {
      const nextNameError = !nameValue.trim()
        ? 'Product name is required.'
        : undefined
      const priceValidation = validatePrice(priceValue)
      const stockValidation = validateStock(stockValue)

      setNameError(nextNameError)
      setPriceError(priceValidation.valid ? undefined : priceValidation.error)
      setStockError(stockValidation.valid ? undefined : stockValidation.error)

      if (nextNameError || !priceValidation.valid || !stockValidation.valid) {
        if (nextNameError && priceValidation.valid && stockValidation.valid) {
          toast({ title: 'Name required', variant: 'destructive' })
        } else {
          toast({
            title: 'Invalid product details',
            description:
              nextNameError ?? priceValidation.error ?? stockValidation.error,
            variant: 'destructive',
          })
        }
        return
      }

      const submittedDraft = activeDirtyDraft

      try {
        const saveResult = await onSave({
          ...product,
          name: nameValue,
          price: priceValidation.value,
          stock: stockValidation.value,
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
          min={0}
          value={priceValue}
          error={priceError}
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
            if (priceError && validatePrice(val).valid) {
              setPriceError(undefined)
            }
          }}
        />
        <Input
          label="Stock"
          labelId={stockLabelId}
          aria-labelledby={`${legendId} ${stockLabelId}`}
          type="number"
          min={0}
          value={stockValue}
          error={stockError}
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
            if (stockError && validateStock(val).valid) {
              setStockError(undefined)
            }
          }}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="primary"
          contextLabel={productLabel}
          isLoading={isSubmitting}
          loadingText="Saving..."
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
      <span className="text-sm text-ink-muted break-words">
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
  const [pagination, setPagination] = useState<{
    page: number
    cursorStack: (string | null)[]
  }>({ page: 1, cursorStack: [null] })
  const page = pagination.page
  const currentCursor = pagination.cursorStack[page - 1] ?? null
  const [hasMore, setHasMore] = useState<boolean>(false)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [searchInput, setSearchInput] = useState<string>('')
  const [searchQuery, setSearchQuery] = useState<string>('')
  const pageSize = DEFAULT_INVENTORY_PAGE_SIZE
  const inventoryRequest = useLatestRequest()
  const socketInstanceRef = useRef<Socket | null>(null)
  const productsRef = useRef<Product[]>(products)
  productsRef.current = products
  const viewStateRef = useRef({ page, hasMore, nextCursor, searchQuery })
  viewStateRef.current = { page, hasMore, nextCursor, searchQuery }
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
  const echoSuppression = useLocalEchoSuppression()
  const stockEcho = echoSuppression.queue('stock_update')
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

  const load = useCallback(
    (preserveError = false) => {
      const { signal, isCurrent, settle } = inventoryRequest.begin()
      setIsLoading(true)
      if (!preserveError) {
        setLoadError(null)
      }
      const params: Record<string, string | number> = {
        limit: pageSize,
      }
      if (currentCursor) {
        params.cursor = currentCursor
      }
      if (searchQuery) {
        params.q = searchQuery
      }
      return api
        .get('/inventory/', { params, signal })
        .then((r) => {
          settle()
          if (!isCurrent()) return
          if (!Array.isArray(r?.data)) {
            productsRef.current = []
            setProducts([])
            setHasMore(false)
            setNextCursor(null)
            setLoadError('Invalid inventory response from server')
            setIsLoading(false)
            if (paginationHandoffRef.current) {
              paginationHandoffRef.current.commit()
              paginationHandoffRef.current = null
            }
            return
          }
          const loadedProducts: Product[] = r.data
          const headerHasMore =
            r.headers?.['x-has-more'] ?? r.headers?.['X-Has-More']
          const headerNextCursor =
            r.headers?.['x-next-cursor'] ?? r.headers?.['X-Next-Cursor']
          const more =
            headerHasMore !== undefined
              ? String(headerHasMore).toLowerCase() === 'true'
              : loadedProducts.length === pageSize
          productsRef.current = loadedProducts
          setProducts(loadedProducts)
          setHasMore(more)
          setNextCursor(
            more &&
              typeof headerNextCursor === 'string' &&
              headerNextCursor.length > 0
              ? headerNextCursor
              : null
          )
          setLoadError(null)
          setIsLoading(false)
          if (paginationHandoffRef.current) {
            paginationHandoffRef.current.commit()
            paginationHandoffRef.current = null
          }
        })
        .catch((err: unknown) => {
          settle()
          if (isCanceledRequest(err) || !isCurrent()) return
          if (getApiErrorStatus(err) === 401) {
            setIsLoading(false)
            return
          }
          const fallback = 'Failed to load inventory'
          const detail = getApiErrorDetail(err, fallback)
          productsRef.current = []
          setProducts([])
          setHasMore(false)
          setNextCursor(null)
          setLoadError(detail.trim() || fallback)
          setIsLoading(false)
          if (paginationHandoffRef.current) {
            paginationHandoffRef.current.commit()
            paginationHandoffRef.current = null
          }
        })
    },
    [currentCursor, inventoryRequest, pageSize, searchQuery]
  )

  useEffect(() => {
    const trimmed = searchInput.trim()
    if (trimmed === searchQuery) return
    const timer = setTimeout(() => {
      paginationHandoffRef.current?.cancel()
      paginationHandoffRef.current = null
      setSearchQuery(trimmed)
      setNextCursor(null)
      setPagination({ page: 1, cursorStack: [null] })
    }, SEARCH_DEBOUNCE_MS)
    unrefTimer(timer)
    return () => clearTimeout(timer)
  }, [searchInput, searchQuery])

  const handleRetryLoad = useCallback(() => {
    load(true)
  }, [load])

  useEffect(() => {
    if (username) {
      load()
    }
    return () => {
      inventoryRequest.abort()
    }
  }, [username, load, inventoryRequest])

  useEffect(() => {
    const activeDeletes = activeDeleteHandoffIdsRef.current
    const draftsMap = draftsRef.current
    return () => {
      paginationHandoffRef.current?.cancel()
      paginationHandoffRef.current = null
      activeDeletes.clear()
      draftsMap.clear()
    }
  }, [])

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
      const next = reconcileProductsDelta(productsRef.current, delta, {
        appendUnseen: false,
      })
      productsRef.current = next
      setProducts(next)
      if (next.length === 0 && viewStateRef.current.page > 1) {
        setPagination((prev) => {
          const nextPage = Math.max(1, prev.page - 1)
          return {
            page: nextPage,
            cursorStack: prev.cursorStack.slice(0, nextPage),
          }
        })
      }
      remoteHandoff?.commit()
    },
    [buildDeleteFocusTargets, prepareFocusHandoff]
  )

  const loadRef = useRef(load)
  loadRef.current = load
  const applyProductsDeltaWithHandoffRef = useRef(applyProductsDeltaWithHandoff)
  applyProductsDeltaWithHandoffRef.current = applyProductsDeltaWithHandoff

  const handleSocket = useCallback(
    (s: Socket) => {
      socketInstanceRef.current = s
      const handleStockUpdate = (payload?: unknown) => {
        const delta = parseStockDelta(payload)
        if (stockEcho.consume()) {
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
        detachSocketListener(s, 'stock_update', handleStockUpdate)
        if (socketInstanceRef.current === s) {
          socketInstanceRef.current = null
        }
      }
    },
    [stockEcho]
  )
  useSocket(handleSocket, Boolean(user), 'inventory')
  const { status: socketStatus } = useSocketStatus()
  const prevSocketStatusRef = useRef<SocketConnectionStatus>(socketStatus)
  const hasConnectedOnceRef = useRef(socketStatus === 'connected')

  useEffect(() => {
    const prev = prevSocketStatusRef.current
    prevSocketStatusRef.current = socketStatus
    if (socketStatus === 'connected') {
      const wasDisconnected =
        hasConnectedOnceRef.current &&
        (prev === 'disconnected' || prev === 'reconnecting')
      hasConnectedOnceRef.current = true
      if (user && wasDisconnected) {
        load()
      }
    }
  }, [socketStatus, user, load])

  const reconcileCreatedProduct = useCallback(
    (created: ProductItem): boolean => {
      const {
        page: currentPage,
        hasMore: currentHasMore,
        searchQuery: currentSearchQuery,
      } = viewStateRef.current
      const activeQuery = currentSearchQuery.trim().toLowerCase()
      if (
        activeQuery.length > 0 &&
        !created.name.toLowerCase().includes(activeQuery)
      ) {
        return true
      }
      if (
        currentPage === 1 &&
        !currentHasMore &&
        productsRef.current.length < pageSize
      ) {
        const next = reconcileProductsDelta(
          productsRef.current,
          {
            updated: [created],
            deleted_ids: [],
          },
          { appendUnseen: true }
        )
        productsRef.current = next
        setProducts(next)
        return true
      }
      return false
    },
    [pageSize]
  )

  const createProduct = useCallback(
    async (payload: { name: string; price: number; stock: number }) => {
      const stockEchoToken = shouldTrackLocalEcho(socketInstanceRef.current)
        ? stockEcho.reserve()
        : null

      try {
        const res = await api.post('/inventory/', payload)
        const created = toProductItem(res?.data)
        if (created) {
          stockEcho.arm(stockEchoToken)
          setLoadError(null)
          if (!reconcileCreatedProduct(created)) {
            await load()
          }
        } else {
          stockEcho.disarm(stockEchoToken)
          await load()
        }
      } catch (e) {
        stockEcho.disarm(stockEchoToken)
        throw e
      }
    },
    [load, reconcileCreatedProduct, stockEcho]
  )

  const handleCreated = useCallback(
    (created?: unknown) => {
      const parsed = toProductItem(created)
      if (parsed) {
        if (shouldTrackLocalEcho(socketInstanceRef.current)) {
          stockEcho.armImmediate()
        }
        setLoadError(null)
        if (!reconcileCreatedProduct(parsed)) {
          load()
        }
        return
      }
      load()
    },
    [load, reconcileCreatedProduct, stockEcho]
  )

  const save = useCallback(
    async (p: Product): Promise<boolean> => {
      const stockEchoToken = shouldTrackLocalEcho(socketInstanceRef.current)
        ? stockEcho.reserve()
        : null

      try {
        const res = await api.put(`/inventory/${p.id}`, p)
        const updated = toProductItem(res?.data)
        draftsRef.current.delete(p.id)
        if (updated) {
          stockEcho.arm(stockEchoToken)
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
          stockEcho.disarm(stockEchoToken)
          toast({ title: 'Saved', description: p.name })
          await load()
        }
        return true
      } catch {
        stockEcho.disarm(stockEchoToken)
        toast({
          title: 'Error',
          description: 'Failed to save',
          variant: 'destructive',
        })
        return false
      }
    },
    [load, stockEcho]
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
      const stockEchoToken = shouldTrackLocalEcho(socketInstanceRef.current)
        ? stockEcho.reserve()
        : null

      try {
        const res = await api.delete(`/inventory/${id}`)
        draftsRef.current.delete(id)
        if (hasDeleteDetail(res?.data)) {
          stockEcho.arm(stockEchoToken)
          const next = reconcileProductsDelta(
            productsRef.current,
            {
              updated: [],
              deleted_ids: [id],
            },
            { appendUnseen: false }
          )
          productsRef.current = next
          setProducts(next)
          activeDeleteHandoffIdsRef.current.delete(id)
          setPendingDeleteProduct(null)
          if (next.length === 0 && viewStateRef.current.page > 1) {
            setPagination((prev) => {
              const nextPage = Math.max(1, prev.page - 1)
              return {
                page: nextPage,
                cursorStack: prev.cursorStack.slice(0, nextPage),
              }
            })
          }
          handoff.commit()
          toast({ title: 'Product deleted' })
        } else {
          stockEcho.disarm(stockEchoToken)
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
        stockEcho.disarm(stockEchoToken)
        toast({
          title: 'Error',
          description: getApiErrorDetail(e, 'Failed to delete'),
          variant: 'destructive',
        })
      }
    },
    [buildDeleteFocusTargets, load, prepareFocusHandoff, stockEcho]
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
    setNextCursor(null)
    setPagination({ page: 1, cursorStack: [null] })
  }, [handoffFocus])

  const handlePrevPage = useCallback(() => {
    if (viewStateRef.current.page <= 1) return
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = prepareFocusHandoff(
      prevPageButtonRef,
      () => [nextPageButtonRef, productsHeadingRef, '#products-heading']
    )
    setPagination((prev) => {
      const nextPage = Math.max(1, prev.page - 1)
      return {
        page: nextPage,
        cursorStack: prev.cursorStack.slice(0, nextPage),
      }
    })
  }, [prepareFocusHandoff])

  const handleNextPage = useCallback(() => {
    const cursorToUse = viewStateRef.current.nextCursor
    if (!viewStateRef.current.hasMore || !cursorToUse) return
    paginationHandoffRef.current?.cancel()
    paginationHandoffRef.current = prepareFocusHandoff(
      nextPageButtonRef,
      () => [prevPageButtonRef, productsHeadingRef, '#products-heading']
    )
    setPagination((prev) => ({
      page: prev.page + 1,
      cursorStack: [...prev.cursorStack.slice(0, prev.page), cursorToUse],
    }))
  }, [prepareFocusHandoff])

  if (!user) return null

  const isReadOnly = user.is_manager === false

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-bold">Inventory</h1>

      <LiveSyncBanner onRefresh={load} />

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
        {isLoading && !loadError && (
          <div
            role="status"
            aria-live="polite"
            className="text-sm text-ink-muted"
          >
            Loading inventory...
          </div>
        )}
        {loadError && (
          <FormErrorBanner
            message={loadError}
            onRetry={handleRetryLoad}
            isRetrying={isLoading}
          />
        )}
        {!isLoading && !loadError && products.length === 0 && (
          <div
            role="status"
            aria-live="polite"
            className="text-sm text-ink-muted"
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
