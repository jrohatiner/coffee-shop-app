'use client'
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
import { toast } from '../components/ui/use-toast'
import Input from '../components/ui/Input'
import Button from '../components/ui/Button'
import ConfirmDialog from '../components/ui/ConfirmDialog'
import FormErrorBanner from '../components/ui/FormErrorBanner'
import { useSocket } from '../hooks/useSocket'
import { useSubmitGuard } from '../hooks/useSubmitGuard'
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
import { getApiErrorDetail, unrefTimer } from '../types/api'

export type Product = ProductItem

export type ProductDraft = {
  name: string
  price: string
  stock: string
}

const DEFAULT_INVENTORY_PAGE_SIZE = 20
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
      <span className="text-sm text-gray-700 break-words">
        ${product.price.toFixed(2)} · Stock: {product.stock}
      </span>
    </li>
  )
})

const InventoryPagination = memo(function InventoryPagination({
  page,
  totalPages,
  startItem,
  endItem,
  totalCount,
  onPrevPage,
  onNextPage,
  prevButtonRef,
  nextButtonRef,
}: {
  page: number
  totalPages: number
  startItem: number
  endItem: number
  totalCount: number
  onPrevPage: () => void
  onNextPage: () => void
  prevButtonRef?: RefObject<HTMLButtonElement>
  nextButtonRef?: RefObject<HTMLButtonElement>
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 max-w-lg">
      <div
        role="status"
        aria-live="polite"
        className="min-w-0 break-words text-sm text-gray-700"
      >
        Page {page} of {totalPages} · Showing {startItem}–{endItem} of{' '}
        {totalCount} {totalCount === 1 ? 'product' : 'products'}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={prevButtonRef}
          type="button"
          disabled={page <= 1}
          className="disabled:opacity-50 disabled:pointer-events-none"
          onClick={onPrevPage}
        >
          Previous
        </Button>
        <Button
          ref={nextButtonRef}
          type="button"
          disabled={page >= totalPages}
          className="disabled:opacity-50 disabled:pointer-events-none"
          onClick={onNextPage}
        >
          Next
        </Button>
      </div>
    </div>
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
  const pageSize = DEFAULT_INVENTORY_PAGE_SIZE
  const requestSeqRef = useRef(0)
  const socketInstanceRef = useRef<Socket | null>(null)
  const productsRef = useRef<Product[]>(products)
  productsRef.current = products
  const draftsRef = useRef<Map<number, Partial<ProductDraft>>>(new Map())
  const productsHeadingRef = useRef<HTMLHeadingElement | null>(null)
  const prevPageButtonRef = useRef<HTMLButtonElement>(null)
  const nextPageButtonRef = useRef<HTMLButtonElement>(null)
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
    return api
      .get('/inventory/')
      .then((r) => {
        if (seq !== requestSeqRef.current) return
        if (!Array.isArray(r?.data)) {
          productsRef.current = []
          setProducts([])
          setLoadError('Invalid inventory response from server')
          setIsLoading(false)
          return
        }
        const loadedProducts: Product[] = r.data
        const presentIds = new Set<number>(
          loadedProducts.map((item) => item.id)
        )
        draftsRef.current.forEach((_draft, draftId) => {
          if (!presentIds.has(draftId)) {
            draftsRef.current.delete(draftId)
          }
        })
        productsRef.current = loadedProducts
        setProducts(loadedProducts)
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
    const draftsMap = draftsRef.current
    return () => {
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
      setProducts((prev) => {
        const next = reconcileProductsDelta(prev, delta)
        productsRef.current = next
        return next
      })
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
  const totalPages = Math.max(1, Math.ceil(products.length / pageSize))
  const currentPage = Math.min(page, totalPages)

  useEffect(() => {
    if (page > totalPages) {
      setPage(totalPages)
    }
  }, [page, totalPages])

  const pageOffset = (currentPage - 1) * pageSize
  const visibleProducts = useMemo(
    () => products.slice(pageOffset, pageOffset + pageSize),
    [products, pageOffset, pageSize]
  )

  const handlePrevPage = useCallback(() => {
    handoffFocus(prevPageButtonRef, () => [
      nextPageButtonRef,
      productsHeadingRef,
      '#products-heading',
    ])
    setPage((prev) => {
      const clamped = Math.min(
        prev,
        Math.max(1, Math.ceil(productsRef.current.length / pageSize))
      )
      return Math.max(1, clamped - 1)
    })
  }, [handoffFocus, pageSize])

  const handleNextPage = useCallback(() => {
    handoffFocus(nextPageButtonRef, () => [
      prevPageButtonRef,
      productsHeadingRef,
      '#products-heading',
    ])
    setPage((prev) => {
      const maxPage = Math.max(
        1,
        Math.ceil(productsRef.current.length / pageSize)
      )
      const clamped = Math.min(prev, maxPage)
      return Math.min(maxPage, clamped + 1)
    })
  }, [handoffFocus, pageSize])

  if (!user) return null

  const isReadOnly = user.is_manager === false
  const startItem = products.length === 0 ? 0 : pageOffset + 1
  const endItem = pageOffset + visibleProducts.length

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
            ? visibleProducts.length > 0 && (
                <ul
                  aria-labelledby="products-heading"
                  className="flex flex-col gap-3"
                >
                  {visibleProducts.map((p) => (
                    <ReadOnlyProductRow key={p.id} product={p} />
                  ))}
                </ul>
              )
            : visibleProducts.map((p) => (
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
        {!loadError && totalPages > 1 && (
          <InventoryPagination
            page={currentPage}
            totalPages={totalPages}
            startItem={startItem}
            endItem={endItem}
            totalCount={products.length}
            onPrevPage={handlePrevPage}
            onNextPage={handleNextPage}
            prevButtonRef={prevPageButtonRef}
            nextButtonRef={nextPageButtonRef}
          />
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
