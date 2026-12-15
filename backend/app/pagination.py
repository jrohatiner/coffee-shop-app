from collections.abc import Sequence
from dataclasses import dataclass
from typing import Annotated, TypeVar

from fastapi import Depends, Query, Response

DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100
MAX_LEGACY_OFFSET = 1000
HAS_MORE_HEADER = "X-Has-More"
NEXT_CURSOR_HEADER = "X-Next-Cursor"

T = TypeVar("T")


@dataclass(frozen=True)
class PaginationParams:
    limit: int = DEFAULT_PAGE_SIZE
    offset: int = 0

    @property
    def fetch_limit(self) -> int:
        return self.limit + 1


def get_pagination_params(
    limit: Annotated[
        int,
        Query(
            ge=1,
            le=MAX_PAGE_SIZE,
            description=f"Maximum number of items to return (1..{MAX_PAGE_SIZE})",
        ),
    ] = DEFAULT_PAGE_SIZE,
    offset: Annotated[
        int,
        Query(
            ge=0,
            le=MAX_LEGACY_OFFSET,
            description=f"Number of items to skip (0..{MAX_LEGACY_OFFSET})",
        ),
    ] = 0,
) -> PaginationParams:
    return PaginationParams(limit=limit, offset=offset)


def get_legacy_pagination_params(
    limit: Annotated[
        int,
        Query(
            ge=1,
            le=MAX_PAGE_SIZE,
            description=f"Maximum number of items to return (1..{MAX_PAGE_SIZE})",
        ),
    ] = DEFAULT_PAGE_SIZE,
    offset: Annotated[
        int,
        Query(
            ge=0,
            le=MAX_LEGACY_OFFSET,
            description=(
                f"Legacy offset (0..{MAX_LEGACY_OFFSET}); prefer cursor pagination"
            ),
        ),
    ] = 0,
) -> PaginationParams:
    return PaginationParams(limit=limit, offset=offset)


Pagination = Annotated[PaginationParams, Depends(get_pagination_params)]
LegacyPagination = Annotated[PaginationParams, Depends(get_legacy_pagination_params)]


def apply_lookahead_page(
    rows: Sequence[T],
    limit: int,
    response: Response,
) -> list[T]:
    has_more = len(rows) > limit
    response.headers[HAS_MORE_HEADER] = "true" if has_more else "false"
    return list(rows[:limit])
