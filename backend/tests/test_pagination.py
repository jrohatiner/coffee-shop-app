import base64
import json
from dataclasses import FrozenInstanceError
from datetime import UTC, datetime, timedelta, timezone
from types import MappingProxyType

import pytest
from fastapi import HTTPException, Response

from app.main import app
from app.pagination import (
    DEFAULT_PAGE_SIZE,
    HAS_MORE_HEADER,
    INVALID_CURSOR_DETAIL,
    MAX_LEGACY_OFFSET,
    MAX_PAGE_SIZE,
    NEXT_CURSOR_HEADER,
    PaginationParams,
    apply_lookahead_page,
    decode_cursor,
    encode_cursor,
    get_legacy_pagination_params,
    get_pagination_params,
    validate_cursor_id,
)
from app.routers import inventory, orders, reports, users
from tests.harness import auth_headers


def test_pagination_params_defaults_fetch_limit_and_immutability():
    params = PaginationParams()
    assert params.limit == DEFAULT_PAGE_SIZE
    assert params.offset == 0
    assert params.fetch_limit == DEFAULT_PAGE_SIZE + 1

    custom = PaginationParams(limit=15, offset=30)
    assert custom.fetch_limit == 16

    with pytest.raises(FrozenInstanceError):
        custom.limit = 10  # type: ignore[misc]


def test_get_pagination_params_helpers():
    assert get_pagination_params(limit=25, offset=5) == PaginationParams(
        limit=25, offset=5
    )
    assert get_legacy_pagination_params(limit=10, offset=100) == PaginationParams(
        limit=10, offset=100
    )


def test_apply_lookahead_page_empty_rows():
    response = Response()
    source: list[int] = []
    page = apply_lookahead_page(source, limit=5, response=response)
    assert page == []
    assert response.headers[HAS_MORE_HEADER] == "false"


def test_apply_lookahead_page_under_limit():
    response = Response()
    source = [1, 2, 3]
    page = apply_lookahead_page(source, limit=5, response=response)
    assert page == [1, 2, 3]
    assert response.headers[HAS_MORE_HEADER] == "false"


def test_apply_lookahead_page_exact_page_size():
    response = Response()
    source = (10, 20, 30)
    page = apply_lookahead_page(source, limit=3, response=response)
    assert page == [10, 20, 30]
    assert response.headers[HAS_MORE_HEADER] == "false"


def test_apply_lookahead_page_overflow():
    response = Response()
    source = ["a", "b", "c", "d"]
    page = apply_lookahead_page(source, limit=3, response=response)
    assert page == ["a", "b", "c"]
    assert source == ["a", "b", "c", "d"]
    assert response.headers[HAS_MORE_HEADER] == "true"


def test_router_constant_reexports_match_canonical_module():
    for router_module in (orders, inventory, users, reports):
        assert router_module.DEFAULT_PAGE_SIZE == DEFAULT_PAGE_SIZE
        assert router_module.MAX_PAGE_SIZE == MAX_PAGE_SIZE

    assert orders.MAX_LEGACY_OFFSET == MAX_LEGACY_OFFSET
    assert inventory.MAX_LEGACY_OFFSET == MAX_LEGACY_OFFSET
    assert users.MAX_LEGACY_OFFSET == MAX_LEGACY_OFFSET
    assert reports.MAX_LEGACY_OFFSET == MAX_LEGACY_OFFSET
    assert NEXT_CURSOR_HEADER == "X-Next-Cursor"


@pytest.mark.parametrize(
    "path",
    [
        "/api/orders/",
        "/api/inventory/",
        "/api/users/",
        "/api/reports/daily",
        "/api/reports/weekly",
        "/api/reports/monthly",
    ],
)
def test_openapi_schema_exposes_pagination_query_bounds(path: str):
    schema = app.openapi()
    operation = schema["paths"][path]["get"]
    params_by_name = {param["name"]: param for param in operation["parameters"]}

    limit_param = params_by_name["limit"]
    assert limit_param["in"] == "query"
    assert limit_param["schema"]["type"] == "integer"
    assert limit_param["schema"]["default"] == DEFAULT_PAGE_SIZE
    assert limit_param["schema"]["minimum"] == 1
    assert limit_param["schema"]["maximum"] == MAX_PAGE_SIZE

    offset_param = params_by_name["offset"]
    assert offset_param["in"] == "query"
    assert offset_param["schema"]["type"] == "integer"
    assert offset_param["schema"]["default"] == 0
    assert offset_param["schema"]["minimum"] == 0
    assert offset_param["schema"]["maximum"] == MAX_LEGACY_OFFSET


@pytest.mark.parametrize("path", ["/inventory/", "/users/"])
def test_shared_pagination_offset_cap_regression(client, path: str):
    manager_headers = auth_headers("manager")

    over_cap = client.get(
        path,
        params={"offset": MAX_LEGACY_OFFSET + 1},
        headers=manager_headers,
    )
    assert over_cap.status_code == 422

    at_cap = client.get(
        path,
        params={"offset": MAX_LEGACY_OFFSET},
        headers=manager_headers,
    )
    assert at_cap.status_code == 200
    assert at_cap.headers.get("x-has-more") == "false"
