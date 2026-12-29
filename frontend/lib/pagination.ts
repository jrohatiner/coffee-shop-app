export type PaginationHeadersLike =
  | Record<string, unknown>
  | { get?: (name: string) => unknown }
  | null
  | undefined

export interface ParsedPaginationHeaders {
  hasMore: boolean
  nextCursor: string | null
}

export interface CursorStackState {
  page: number
  cursorStack: (string | null)[]
}

function readHeaderCaseInsensitive(
  headers: PaginationHeadersLike,
  lowerName: string,
  canonicalName: string
): unknown {
  if (!headers || typeof headers !== 'object') {
    return undefined
  }

  if (
    'get' in headers &&
    typeof (headers as { get?: unknown }).get === 'function'
  ) {
    const value = (headers as { get: (name: string) => unknown }).get(lowerName)
    if (value !== undefined && value !== null) {
      return value
    }
  }

  const record = headers as Record<string, unknown>
  if (record[lowerName] !== undefined && record[lowerName] !== null) {
    return record[lowerName]
  }
  if (record[canonicalName] !== undefined && record[canonicalName] !== null) {
    return record[canonicalName]
  }

  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === lowerName) {
      const value = record[key]
      if (value !== undefined && value !== null) {
        return value
      }
    }
  }

  return undefined
}

export function parsePaginationHeaders(
  headers: PaginationHeadersLike,
  itemCount: number,
  pageSize: number
): ParsedPaginationHeaders {
  const headerHasMore = readHeaderCaseInsensitive(
    headers,
    'x-has-more',
    'X-Has-More'
  )
  const headerNextCursor = readHeaderCaseInsensitive(
    headers,
    'x-next-cursor',
    'X-Next-Cursor'
  )

  const hasMore =
    headerHasMore !== undefined
      ? String(headerHasMore).trim().toLowerCase() === 'true'
      : itemCount === pageSize

  const nextCursor =
    hasMore &&
    typeof headerNextCursor === 'string' &&
    headerNextCursor.length > 0
      ? headerNextCursor
      : null

  return { hasMore, nextCursor }
}

export function createInitialCursorStack(): CursorStackState {
  return { page: 1, cursorStack: [null] }
}

export function getCurrentCursor(state: CursorStackState): string | null {
  return state.cursorStack[state.page - 1] ?? null
}

export function pushCursorPage(
  state: CursorStackState,
  nextCursor: string | null
): CursorStackState {
  if (!nextCursor) {
    return state
  }
  return {
    page: state.page + 1,
    cursorStack: [...state.cursorStack.slice(0, state.page), nextCursor],
  }
}

export function popCursorPage(state: CursorStackState): CursorStackState {
  if (state.page <= 1) {
    return state
  }
  const prevPage = Math.max(1, state.page - 1)
  return {
    page: prevPage,
    cursorStack: state.cursorStack.slice(0, prevPage),
  }
}
