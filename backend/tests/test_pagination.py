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


def test_encode_cursor_format_and_round_trip():
    payload = {"name": "Café Latte", "id": 42}
    token = encode_cursor(payload)

    assert token.isascii()
    assert "=" not in token
    expected_raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    expected_token = base64.urlsafe_b64encode(expected_raw).decode("ascii").rstrip("=")
    assert token == expected_token
    assert decode_cursor(token, expected_keys={"name", "id"}) == payload

    # Non-dict Mapping inputs are supported with identical output.
    proxy_token = encode_cursor(MappingProxyType(payload))
    assert proxy_token == token


@pytest.mark.parametrize(
    "payload",
    [
        {"id": 1},  # length mod 4 == 0
        {"id": 12},  # length mod 4 == 2
        {"id": 123},  # length mod 4 == 3
        {"name": "ab", "id": 7},
    ],
)
def test_decode_cursor_restores_padding_and_accepts_padded_tokens(
    payload: dict[str, object],
):
    unpadded = encode_cursor(payload)
    assert "=" not in unpadded
    assert decode_cursor(unpadded, expected_keys=set(payload.keys())) == payload

    padded = unpadded + "=" * (-len(unpadded) % 4)
    assert decode_cursor(padded, expected_keys=set(payload.keys())) == payload


@pytest.mark.parametrize("status_code", [400, 422])
@pytest.mark.parametrize(
    "bad_cursor",
    [
        "",
        "   ",
        "\t\n",
        f" {encode_cursor({'id': 1})}",
        f"{encode_cursor({'id': 1})} ",
        f"\n{encode_cursor({'id': 1})}\n",
    ],
)
def test_decode_cursor_rejects_empty_and_whitespace(bad_cursor: str, status_code: int):
    with pytest.raises(HTTPException) as exc_info:
        decode_cursor(bad_cursor, expected_keys={"id"}, status_code=status_code)
    assert exc_info.value.status_code == status_code
    assert exc_info.value.detail == INVALID_CURSOR_DETAIL


@pytest.mark.parametrize("status_code", [400, 422])
@pytest.mark.parametrize(
    "bad_cursor",
    [
        "not-valid-base64!!!",
        "a",  # invalid base64 length (len % 4 == 1)
        "café",  # non-ASCII
        base64.urlsafe_b64encode(b"\xff\xfe").decode("ascii").rstrip("="),
        base64.urlsafe_b64encode(b"not-json").decode("ascii").rstrip("="),
        base64.urlsafe_b64encode(b"[1,2,3]").decode("ascii").rstrip("="),
        base64.urlsafe_b64encode(b"123").decode("ascii").rstrip("="),
        base64.urlsafe_b64encode(b"null").decode("ascii").rstrip("="),
    ],
)
def test_decode_cursor_rejects_malformed_base64_and_json(
    bad_cursor: str, status_code: int
):
    with pytest.raises(HTTPException) as exc_info:
        decode_cursor(bad_cursor, expected_keys={"id"}, status_code=status_code)
    assert exc_info.value.status_code == status_code
    assert exc_info.value.detail == INVALID_CURSOR_DETAIL


@pytest.mark.parametrize("status_code", [400, 422])
@pytest.mark.parametrize(
    "payload",
    [
        {},
        {"id": 1},
        {"name": "Latte"},
        {"name": "Latte", "id": 1, "extra": True},
        {"other": 1, "id": 1},
    ],
)
def test_decode_cursor_rejects_key_set_mismatch(
    payload: dict[str, object], status_code: int
):
    token = encode_cursor(payload)
    with pytest.raises(HTTPException) as exc_info:
        decode_cursor(token, expected_keys={"name", "id"}, status_code=status_code)
    assert exc_info.value.status_code == status_code
    assert exc_info.value.detail == INVALID_CURSOR_DETAIL


def test_validate_cursor_id_accepts_positive_integers():
    assert validate_cursor_id(1) == 1
    assert validate_cursor_id(999_999, status_code=422) == 999_999


@pytest.mark.parametrize("status_code", [400, 422])
@pytest.mark.parametrize("bad_id", [True, False, 0, -1, -42, "1", 1.5, None, [1]])
def test_validate_cursor_id_rejects_booleans_non_ints_and_non_positive(
    bad_id: object, status_code: int
):
    with pytest.raises(HTTPException) as exc_info:
        validate_cursor_id(bad_id, status_code=status_code)
    assert exc_info.value.status_code == status_code
    assert exc_info.value.detail == INVALID_CURSOR_DETAIL


def test_router_cursor_helpers_preserve_wire_format_and_status_codes():
    # Orders router: UTC normalization + HTTP 400
    offset_tz = timezone(timedelta(hours=-5))
    aware_dt = datetime(2026, 11, 10, 4, 30, 0, tzinfo=offset_tz)
    expected_utc_iso = "2026-11-10T09:30:00+00:00"
    order_token = orders._encode_order_cursor(aware_dt, 7)
    assert order_token == encode_cursor({"created_at": expected_utc_iso, "id": 7})
    assert orders._decode_order_cursor(order_token) == (
        datetime(2026, 11, 10, 9, 30, 0, tzinfo=UTC).replace(tzinfo=None),
        7,
    )
    with pytest.raises(HTTPException) as order_exc:
        orders._decode_order_cursor("bad!!!")
    assert order_exc.value.status_code == 400
    assert order_exc.value.detail == INVALID_CURSOR_DETAIL

    # Inventory router: HTTP 422
    product_token = inventory._encode_product_cursor("Espresso", 12)
    assert product_token == encode_cursor({"name": "Espresso", "id": 12})
    assert inventory._decode_product_cursor(product_token) == ("Espresso", 12)
    with pytest.raises(HTTPException) as inv_exc:
        inventory._decode_product_cursor(encode_cursor({"name": 123, "id": 12}))
    assert inv_exc.value.status_code == 422
    assert inv_exc.value.detail == INVALID_CURSOR_DETAIL

    # Users router: HTTP 400
    user_token = users._encode_user_cursor(5)
    assert user_token == encode_cursor({"id": 5})
    assert users._decode_user_cursor(user_token) == 5
    with pytest.raises(HTTPException) as user_exc:
        users._decode_user_cursor(encode_cursor({"id": True}))
    assert user_exc.value.status_code == 400
    assert user_exc.value.detail == INVALID_CURSOR_DETAIL
