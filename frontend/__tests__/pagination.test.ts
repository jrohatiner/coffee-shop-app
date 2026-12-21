import {
  createInitialCursorStack,
  getCurrentCursor,
  parsePaginationHeaders,
  popCursorPage,
  pushCursorPage,
} from '../lib/pagination'

describe('parsePaginationHeaders', () => {
  test('parses lowercase x-has-more and x-next-cursor headers', () => {
    expect(
      parsePaginationHeaders(
        { 'x-has-more': 'true', 'x-next-cursor': 'cursor-2' },
        5,
        20
      )
    ).toEqual({
      hasMore: true,
      nextCursor: 'cursor-2',
    })
  })

  test('parses canonical and arbitrary-case headers case-insensitively', () => {
    expect(
      parsePaginationHeaders(
        { 'X-Has-More': 'TRUE', 'X-Next-Cursor': 'cursor-3' },
        1,
        20
      )
    ).toEqual({
      hasMore: true,
      nextCursor: 'cursor-3',
    })

    expect(
      parsePaginationHeaders(
        { 'X-HAS-MORE': 'True', 'x-NEXT-Cursor': 'cursor-4' },
        1,
        20
      )
    ).toEqual({
      hasMore: true,
      nextCursor: 'cursor-4',
    })
  })

  test('supports AxiosHeaders-like objects with .get()', () => {
    const headerMap = new Map<string, string>([
      ['x-has-more', 'true'],
      ['x-next-cursor', 'cursor-from-get'],
    ])
    const headersLike = {
      get: (name: string) => headerMap.get(name.toLowerCase()),
    }

    expect(parsePaginationHeaders(headersLike, 2, 20)).toEqual({
      hasMore: true,
      nextCursor: 'cursor-from-get',
    })
  })

  test('falls back to itemCount === pageSize when x-has-more is missing or undefined', () => {
    expect(parsePaginationHeaders(undefined, 20, 20)).toEqual({
      hasMore: true,
      nextCursor: null,
    })

    expect(parsePaginationHeaders(null, 19, 20)).toEqual({
      hasMore: false,
      nextCursor: null,
    })

    expect(
      parsePaginationHeaders({ 'x-next-cursor': 'cursor-fallback' }, 20, 20)
    ).toEqual({
      hasMore: true,
      nextCursor: 'cursor-fallback',
    })

    expect(
      parsePaginationHeaders({ 'x-next-cursor': 'cursor-ignored' }, 10, 20)
    ).toEqual({
      hasMore: false,
      nextCursor: null,
    })
  })

  test('normalizes nextCursor to null when hasMore is false or cursor is empty/non-string', () => {
    expect(
      parsePaginationHeaders(
        { 'x-has-more': 'false', 'x-next-cursor': 'cursor-unused' },
        20,
        20
      )
    ).toEqual({
      hasMore: false,
      nextCursor: null,
    })

    expect(
      parsePaginationHeaders(
        { 'x-has-more': 'true', 'x-next-cursor': '' },
        20,
        20
      )
    ).toEqual({
      hasMore: true,
      nextCursor: null,
    })

    expect(
      parsePaginationHeaders(
        { 'x-has-more': 'true', 'x-next-cursor': 12345 },
        20,
        20
      )
    ).toEqual({
      hasMore: true,
      nextCursor: null,
    })
  })
})

describe('cursor stack helpers', () => {
  test('createInitialCursorStack returns page 1 with [null] stack', () => {
    const initial = createInitialCursorStack()
    expect(initial).toEqual({ page: 1, cursorStack: [null] })
    expect(getCurrentCursor(initial)).toBeNull()
  })

  test('pushCursorPage appends cursor immutably and ignores null or empty cursors', () => {
    const p1 = createInitialCursorStack()
    expect(pushCursorPage(p1, null)).toBe(p1)
    expect(pushCursorPage(p1, '')).toBe(p1)

    const p2 = pushCursorPage(p1, 'cursor-p2')
    expect(p2).toEqual({ page: 2, cursorStack: [null, 'cursor-p2'] })
    expect(getCurrentCursor(p2)).toBe('cursor-p2')
    expect(p1).toEqual({ page: 1, cursorStack: [null] })

    const p3 = pushCursorPage(p2, 'cursor-p3')
    expect(p3).toEqual({
      page: 3,
      cursorStack: [null, 'cursor-p2', 'cursor-p3'],
    })
    expect(getCurrentCursor(p3)).toBe('cursor-p3')
  })

  test('pushCursorPage truncates stale forward entries beyond current page', () => {
    const stale = {
      page: 2,
      cursorStack: [null, 'cursor-p2', 'stale-p3', 'stale-p4'],
    }
    const next = pushCursorPage(stale, 'fresh-p3')
    expect(next).toEqual({
      page: 3,
      cursorStack: [null, 'cursor-p2', 'fresh-p3'],
    })
  })

  test('popCursorPage rewinds one page immutably and stays at page 1', () => {
    const p1 = createInitialCursorStack()
    expect(popCursorPage(p1)).toBe(p1)

    const p3 = pushCursorPage(pushCursorPage(p1, 'cursor-p2'), 'cursor-p3')
    const p2 = popCursorPage(p3)
    expect(p2).toEqual({ page: 2, cursorStack: [null, 'cursor-p2'] })
    expect(getCurrentCursor(p2)).toBe('cursor-p2')
    expect(p3.cursorStack).toEqual([null, 'cursor-p2', 'cursor-p3'])

    const backToP1 = popCursorPage(p2)
    expect(backToP1).toEqual({ page: 1, cursorStack: [null] })
    expect(getCurrentCursor(backToP1)).toBeNull()
    expect(popCursorPage(backToP1)).toBe(backToP1)
  })

  test('getCurrentCursor returns null when page index is out of bounds', () => {
    expect(getCurrentCursor({ page: 5, cursorStack: [null] })).toBeNull()
    expect(getCurrentCursor({ page: 0, cursorStack: [null] })).toBeNull()
  })
})
