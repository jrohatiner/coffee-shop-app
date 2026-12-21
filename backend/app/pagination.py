import base64
import binascii
import json
from collections.abc import Mapping, Sequence
from collections.abc import Set as AbstractSet
from dataclasses import dataclass
from typing import Annotated, Any, TypeVar

from fastapi import Depends, HTTPException, Query, Response

DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100
MAX_LEGACY_OFFSET = 1000
HAS_MORE_HEADER = "X-Has-More"
NEXT_CURSOR_HEADER = "X-Next-Cursor"
INVALID_CURSOR_DETAIL = "Invalid cursor"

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


def encode_cursor(payload: Mapping[str, Any]) -> str:
    data = payload if isinstance(payload, dict) else dict(payload)
    raw = json.dumps(data, separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_cursor(
    cursor: str,
    *,
    expected_keys: AbstractSet[str],
    status_code: int = 400,
) -> dict[str, Any]:
    if not cursor or cursor.strip() != cursor:
        raise HTTPException(status_code=status_code, detail=INVALID_CURSOR_DETAIL)
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        raw = base64.urlsafe_b64decode(padded.encode("ascii"))
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError, binascii.Error, json.JSONDecodeError):
        raise HTTPException(
            status_code=status_code, detail=INVALID_CURSOR_DETAIL
        ) from None

    if not isinstance(data, dict) or set(data.keys()) != expected_keys:
        raise HTTPException(status_code=status_code, detail=INVALID_CURSOR_DETAIL)

    return data


def validate_cursor_id(raw_id: object, *, status_code: int = 400) -> int:
    if isinstance(raw_id, bool) or not isinstance(raw_id, int) or raw_id <= 0:
        raise HTTPException(status_code=status_code, detail=INVALID_CURSOR_DETAIL)
    return raw_id
