import base64
import json
import logging
import time
from contextlib import nullcontext
from unittest.mock import MagicMock, patch

from sqlalchemy import create_engine, event, inspect, select, text, tuple_
from sqlalchemy.dialects import postgresql
from sqlalchemy.exc import OperationalError

from app import auth, models
from app.database import Base
from app.main import ensure_indexes
from app.routers.inventory import (
    DEFAULT_PAGE_SIZE,
    MAX_LEGACY_OFFSET,
    MAX_PAGE_SIZE,
    _encode_product_cursor,
)
from tests.conftest import test_engine


def _auth_headers(username: str) -> dict[str, str]:
    token = auth.create_access_token({"sub": username})
    return {"Authorization": f"Bearer {token}"}


def _seed_products(
    db_session,
    items: list[tuple[str, float, int]],
) -> list[int]:
    products = [
        models.Product(name=name, price=price, stock=stock)
        for name, price, stock in items
    ]
    db_session.add_all(products)
    db_session.commit()
    for p in products:
        db_session.refresh(p)
    return [p.id for p in products]


def test_get_inventory_default_bounds_deterministic_order_and_aliases(
    client, db_session
):
    # Seed 25 products in unsorted order.
    _seed_products(
        db_session,
        [
            (f"Drink {25 - idx:02d}", 3.5 + (idx % 5) * 0.25, 10 + idx)
            for idx in range(25)
        ],
    )
    staff_headers = _auth_headers("staff")

    expected = list(
        db_session.scalars(
            select(models.Product).order_by(
                models.Product.name.asc(), models.Product.id.asc()
            )
        ).all()
    )
    assert len(expected) == 25

    for path in ("/inventory/", "/inventory", "/api/inventory/", "/api/inventory"):
        resp = client.get(path, headers=staff_headers, follow_redirects=False)
        assert resp.status_code == 200
        assert resp.headers.get("x-has-more") == "true"
        body = resp.json()
        assert len(body) == DEFAULT_PAGE_SIZE
        assert [(p["name"], p["id"]) for p in body] == [
            (p.name, p.id) for p in expected[:DEFAULT_PAGE_SIZE]
        ]
        # Verify ProductOut response shape is preserved
        assert set(body[0].keys()) == {"id", "name", "price", "stock"}


def test_get_inventory_multi_page_traversal_and_exact_boundary(client, db_session):
    # Seed 23 products total
    extra_ids = _seed_products(
        db_session,
        [(f"Item {idx:03d}", 4.0, 20) for idx in range(23)],
    )
    manager_headers = _auth_headers("manager")

    expected_keys = [
        (p.name, p.id)
        for p in db_session.scalars(
            select(models.Product).order_by(
                models.Product.name.asc(), models.Product.id.asc()
            )
        ).all()
    ]
    assert len(expected_keys) == 23

    p1 = client.get(
        "/inventory/", params={"limit": 10, "offset": 0}, headers=manager_headers
    )
    p2 = client.get(
        "/inventory/", params={"limit": 10, "offset": 10}, headers=manager_headers
    )
    p3 = client.get(
        "/inventory/", params={"limit": 10, "offset": 20}, headers=manager_headers
    )
    p4 = client.get(
        "/inventory/", params={"limit": 10, "offset": 30}, headers=manager_headers
    )

    assert p1.status_code == 200 and p1.headers.get("x-has-more") == "true"
    assert p2.status_code == 200 and p2.headers.get("x-has-more") == "true"
    assert p3.status_code == 200 and p3.headers.get("x-has-more") == "false"
    assert p4.status_code == 200 and p4.headers.get("x-has-more") == "false"

    combined = [(p["name"], p["id"]) for page in (p1, p2, p3) for p in page.json()]
    assert combined == expected_keys
    assert p4.json() == []

    # Delete 3 products to leave exactly 20 (exact multiple of limit=10)
    for pid in extra_ids[-3:]:
        del_resp = client.delete(f"/inventory/{pid}", headers=manager_headers)
        assert del_resp.status_code == 200

    exact_p1 = client.get(
        "/inventory/", params={"limit": 10, "offset": 0}, headers=manager_headers
    )
    exact_p2 = client.get(
        "/inventory/", params={"limit": 10, "offset": 10}, headers=manager_headers
    )
    assert exact_p1.headers.get("x-has-more") == "true"
    assert len(exact_p1.json()) == 10
    assert exact_p2.headers.get("x-has-more") == "false"
    assert len(exact_p2.json()) == 10


def test_get_inventory_search_q_case_insensitive_pagination_and_wildcard_escaping(
    client, db_session
):
    _seed_products(
        db_session,
        [(f"Iced Latte {idx:02d}", 4.75, 15) for idx in range(30)]
        + [
            ("Matcha 100% Pure", 5.5, 12),
            ("Matcha 1000 Blend", 5.25, 12),
            ("House_Blend Roast", 6.0, 8),
            ("HouseXBlend Roast", 6.0, 8),
        ],
    )
    headers = _auth_headers("staff")

    # 30 Iced Latte matching products
    page1 = client.get(
        "/inventory/",
        params={"limit": 25, "offset": 0, "q": "  LATTE  "},
        headers=headers,
    )
    assert page1.status_code == 200
    assert page1.headers.get("x-has-more") == "true"
    body1 = page1.json()
    assert len(body1) == 25
    assert all("latte" in item["name"].lower() for item in body1)

    page2 = client.get(
        "/inventory/",
        params={"limit": 25, "offset": 25, "q": "latte"},
        headers=headers,
    )
    assert page2.status_code == 200
    assert page2.headers.get("x-has-more") == "false"
    body2 = page2.json()
    assert len(body2) == 5
    assert all("latte" in item["name"].lower() for item in body2)

    all_names = [p["name"] for p in body1 + body2]
    assert all_names == sorted(all_names)

    # Literal '%' and '_' must be escaped so they do not act as SQL LIKE wildcards
    pct_resp = client.get("/inventory/", params={"q": "100%"}, headers=headers)
    assert pct_resp.status_code == 200
    assert [p["name"] for p in pct_resp.json()] == ["Matcha 100% Pure"]

    underscore_resp = client.get(
        "/inventory/", params={"q": "House_Blend"}, headers=headers
    )
    assert underscore_resp.status_code == 200
    assert [p["name"] for p in underscore_resp.json()] == ["House_Blend Roast"]


def test_get_inventory_validation_422_and_auth(client):
    assert client.get("/inventory/").status_code == 401

    headers = _auth_headers("staff")
    assert (
        client.get("/inventory/", params={"limit": 0}, headers=headers).status_code
        == 422
    )
    assert (
        client.get("/inventory/", params={"limit": -5}, headers=headers).status_code
        == 422
    )
    assert (
        client.get(
            "/inventory/", params={"limit": MAX_PAGE_SIZE + 1}, headers=headers
        ).status_code
        == 422
    )
    assert (
        client.get("/inventory/", params={"offset": -1}, headers=headers).status_code
        == 422
    )
    assert (
        client.get(
            "/inventory/",
            params={"offset": MAX_LEGACY_OFFSET + 1},
            headers=headers,
        ).status_code
        == 422
    )

    at_max_offset = client.get(
        "/inventory/", params={"offset": MAX_LEGACY_OFFSET}, headers=headers
    )
    assert at_max_offset.status_code == 200
    assert at_max_offset.headers.get("x-has-more") == "false"

    at_max = client.get("/inventory/", params={"limit": MAX_PAGE_SIZE}, headers=headers)
    assert at_max.status_code == 200
    assert at_max.headers.get("x-has-more") == "false"


def test_get_inventory_1000_product_bounded_payload_and_query_limit_benchmark(
    client, db_session
):
    # Seed 1,000 products to verify bounded SQL LIMIT and constant payload size
    _seed_products(
        db_session,
        [
            (
                f"Catalog Drink {idx:04d}",
                round(3.0 + (idx % 20) * 0.25, 2),
                10 + (idx % 50),
            )
            for idx in range(1000)
        ],
    )
    headers = _auth_headers("staff")

    # Baseline full-catalog payload size for comparison
    all_products = list(
        db_session.scalars(
            select(models.Product).order_by(
                models.Product.name.asc(), models.Product.id.asc()
            )
        ).all()
    )
    full_catalog_payload_bytes = len(
        json.dumps(
            [
                {"id": p.id, "name": p.name, "price": p.price, "stock": p.stock}
                for p in all_products
            ]
        ).encode("utf-8")
    )

    statements: list[str] = []

    def _record_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement)

    event.listen(test_engine, "before_cursor_execute", _record_sql)
    try:
        resp_p1 = client.get("/inventory/", headers=headers)
        resp_p2 = client.get(
            "/inventory/", params={"limit": 20, "offset": 500}, headers=headers
        )
    finally:
        event.remove(test_engine, "before_cursor_execute", _record_sql)

    assert resp_p1.status_code == 200
    assert resp_p2.status_code == 200
    assert resp_p1.headers.get("x-has-more") == "true"
    assert resp_p2.headers.get("x-has-more") == "true"
    assert len(resp_p1.json()) == DEFAULT_PAGE_SIZE
    assert len(resp_p2.json()) == DEFAULT_PAGE_SIZE

    # Page payloads stay tiny and bounded vs the 1,000-product catalog (>25x smaller)
    p1_bytes = len(resp_p1.content)
    p2_bytes = len(resp_p2.content)
    assert p1_bytes * 25 < full_catalog_payload_bytes
    assert p2_bytes * 25 < full_catalog_payload_bytes
    assert abs(p1_bytes - p2_bytes) < 512

    product_selects = [s for s in statements if "FROM products" in s]
    assert len(product_selects) == 2
    assert all(
        "LIMIT" in s.upper() and "ORDER BY" in s.upper() for s in product_selects
    )


def test_get_inventory_cursor_traversal_and_search_no_duplicates_or_skips(
    client, db_session
):
    _seed_products(
        db_session,
        [(f"Iced Latte {idx:02d}", 4.5, 15) for idx in range(12)]
        + [(f"Cold Brew {idx:02d}", 4.0, 20) for idx in range(11)],
    )
    headers = _auth_headers("staff")

    expected_all = [
        (p.name, p.id)
        for p in db_session.scalars(
            select(models.Product).order_by(
                models.Product.name.asc(), models.Product.id.asc()
            )
        ).all()
    ]
    assert len(expected_all) == 23

    collected: list[tuple[str, int]] = []
    cursor: str | None = None
    pages = 0
    while True:
        params: dict[str, str | int] = {"limit": 7}
        if cursor is not None:
            params["cursor"] = cursor
        resp = client.get("/inventory/", params=params, headers=headers)
        assert resp.status_code == 200
        batch = resp.json()
        collected.extend((p["name"], p["id"]) for p in batch)
        pages += 1
        if resp.headers.get("x-has-more") == "true":
            cursor = resp.headers.get("x-next-cursor")
            assert cursor is not None and len(cursor) > 0
        else:
            assert resp.headers.get("x-has-more") == "false"
            assert "x-next-cursor" not in resp.headers
            break

    assert pages == 4
    assert collected == expected_all

    # Exact multiple of limit (12 Iced Lattes, limit=6 -> 2 pages, no next cursor)
    latte_collected: list[str] = []
    cursor = None
    latte_pages = 0
    while True:
        params = {"limit": 6, "q": "latte"}
        if cursor is not None:
            params["cursor"] = cursor
        resp = client.get("/inventory/", params=params, headers=headers)
        assert resp.status_code == 200
        batch = resp.json()
        latte_collected.extend(p["name"] for p in batch)
        latte_pages += 1
        if resp.headers.get("x-has-more") == "true":
            cursor = resp.headers.get("x-next-cursor")
            assert cursor
        else:
            assert resp.headers.get("x-has-more") == "false"
            assert "x-next-cursor" not in resp.headers
            break

    assert latte_pages == 2
    assert len(latte_collected) == 12
    assert latte_collected == sorted(latte_collected)


def test_get_inventory_cursor_validation_422(client, db_session):
    _seed_products(
        db_session,
        [(f"Espresso {idx:02d}", 3.5, 10) for idx in range(5)],
    )
    headers = _auth_headers("staff")

    page1 = client.get("/inventory/", params={"limit": 2}, headers=headers)
    assert page1.status_code == 200
    valid_cursor = page1.headers["x-next-cursor"]

    # cursor + offset=0 is allowed
    ok_resp = client.get(
        "/inventory/",
        params={"limit": 2, "cursor": valid_cursor, "offset": 0},
        headers=headers,
    )
    assert ok_resp.status_code == 200

    # cursor + offset > 0 returns HTTP 422
    combo_resp = client.get(
        "/inventory/",
        params={"limit": 2, "cursor": valid_cursor, "offset": 2},
        headers=headers,
    )
    assert combo_resp.status_code == 422

    # Malformed cursors return HTTP 422
    bad_cursors = [
        "",
        "   ",
        "not-valid-base64!!!",
        base64.urlsafe_b64encode(b"not-json").decode("ascii"),
        base64.urlsafe_b64encode(json.dumps({"id": 1}).encode()).decode("ascii"),
        base64.urlsafe_b64encode(
            json.dumps({"name": "Espresso", "id": 1, "extra": True}).encode()
        ).decode("ascii"),
        base64.urlsafe_b64encode(json.dumps({"name": 123, "id": 1}).encode()).decode(
            "ascii"
        ),
        base64.urlsafe_b64encode(
            json.dumps({"name": "Espresso", "id": 0}).encode()
        ).decode("ascii"),
        base64.urlsafe_b64encode(
            json.dumps({"name": "Espresso", "id": True}).encode()
        ).decode("ascii"),
    ]
    for bad in bad_cursors:
        resp = client.get("/inventory/", params={"cursor": bad}, headers=headers)
        assert resp.status_code == 422, f"Expected 422 for cursor={bad!r}"


def test_ensure_indexes_creates_composite_and_postgres_trgm_idempotently(
    tmp_path, caplog
):
    # 1. SQLite: creates ix_products_name_id cleanly and skips PostgreSQL-only DDL
    db_file = tmp_path / "sqlite_indexes.db"
    sqlite_eng = create_engine(
        f"sqlite:///{db_file}", connect_args={"check_same_thread": False}
    )
    try:
        with sqlite_eng.begin() as conn:
            Base.metadata.create_all(bind=conn)
            ensure_indexes(bind_engine=conn)
            # Re-run to verify idempotency
            ensure_indexes(bind_engine=conn)
        product_indexes = {
            idx["name"]: tuple(idx["column_names"])
            for idx in inspect(sqlite_eng).get_indexes("products")
        }
        assert product_indexes.get("ix_products_name_id") == ("name", "id")
    finally:
        sqlite_eng.dispose()

    # 2. PostgreSQL: executes pg_trgm extension + GIN trigram index DDL
    executed_sql: list[str] = []
    mock_conn = MagicMock()
    mock_conn.dialect.name = "postgresql"
    mock_conn.in_transaction.return_value = True
    mock_conn.begin_nested.side_effect = lambda: nullcontext()
    mock_conn.execute.side_effect = lambda stmt: executed_sql.append(str(stmt))

    mock_inspector = MagicMock()
    mock_inspector.get_table_names.return_value = list(Base.metadata.tables.keys())
    mock_inspector.get_indexes.side_effect = lambda table_name, schema=None: [
        {"name": idx.name} for idx in Base.metadata.tables[table_name].indexes
    ]

    with patch("app.main.inspect", return_value=mock_inspector):
        from app.main import _ensure_indexes_on_connection

        _ensure_indexes_on_connection(mock_conn)

    assert any("CREATE EXTENSION IF NOT EXISTS pg_trgm" in s for s in executed_sql)
    assert any(
        "CREATE INDEX IF NOT EXISTS ix_products_name_trgm" in s
        and "USING gin (name gin_trgm_ops)" in s
        for s in executed_sql
    )

    # 3. Restricted PostgreSQL role: logs warning and skips only the trigram index
    restricted_sql: list[str] = []

    def _fail_extension(stmt):
        sql = str(stmt)
        restricted_sql.append(sql)
        if "CREATE EXTENSION" in sql:
            raise OperationalError(sql, {}, Exception("permission denied"))

    mock_conn_restricted = MagicMock()
    mock_conn_restricted.dialect.name = "postgresql"
    mock_conn_restricted.in_transaction.return_value = True
    mock_conn_restricted.begin_nested.side_effect = lambda: nullcontext()
    mock_conn_restricted.execute.side_effect = _fail_extension

    with (
        caplog.at_level(logging.WARNING, logger="app.main"),
        patch("app.main.inspect", return_value=mock_inspector),
    ):
        _ensure_indexes_on_connection(mock_conn_restricted)

    assert any("pg_trgm" in rec.message for rec in caplog.records)
    assert not any("ix_products_name_trgm" in s for s in restricted_sql)


def test_get_inventory_keyset_query_plan_pg_sql_and_benchmark(client, db_session):
    total_products = 5000
    db_session.add_all(
        [
            models.Product(
                name=f"Benchmark Coffee {idx:05d}",
                price=round(3.0 + (idx % 10) * 0.25, 2),
                stock=10 + (idx % 50),
            )
            for idx in range(total_products)
        ]
    )
    db_session.commit()

    # 1. Verify PostgreSQL compiled SQL omits OFFSET when keyset cursor is applied
    keyset_stmt = (
        select(models.Product)
        .where(
            tuple_(models.Product.name, models.Product.id)
            > ("Benchmark Coffee 04000", 4001)
        )
        .order_by(models.Product.name.asc(), models.Product.id.asc())
        .limit(21)
    )
    pg_sql = str(
        keyset_stmt.compile(
            dialect=postgresql.dialect(), compile_kwargs={"literal_binds": False}
        )
    )
    assert "OFFSET" not in pg_sql.upper()
    assert "LIMIT" in pg_sql.upper()
    assert "(products.name, products.id) >" in pg_sql

    # 2. Verify SQLite EXPLAIN QUERY PLAN uses index SEARCH (no SCAN or TEMP B-TREE)
    if test_engine.dialect.name == "sqlite":
        plan_rows = db_session.execute(
            text(
                "EXPLAIN QUERY PLAN "
                "SELECT id, name, price, stock FROM products "
                "WHERE (name, id) > (:name, :id) "
                "ORDER BY name ASC, id ASC LIMIT 21"
            ),
            {"name": "Benchmark Coffee 04000", "id": 4001},
        ).all()
        plan_text = " ".join(str(row) for row in plan_rows)
        assert "SEARCH products USING INDEX" in plan_text, (
            f"Expected index SEARCH for keyset pagination, got: {plan_text}"
        )
        assert "SCAN" not in plan_text, f"Unexpected table SCAN: {plan_text}"
        assert "TEMP B-TREE" not in plan_text, f"Unexpected temp sort: {plan_text}"

    # 3. Verify HTTP keyset pagination at 80% depth omits OFFSET and matches offset
    headers = _auth_headers("staff")
    anchor_row = db_session.scalars(
        select(models.Product)
        .order_by(models.Product.name.asc(), models.Product.id.asc())
        .offset(3999)
        .limit(1)
    ).first()
    assert anchor_row is not None
    deep_cursor = _encode_product_cursor(anchor_row.name, anchor_row.id)

    statements: list[tuple[str, object]] = []

    def _capture(_conn, _cursor, statement, parameters, _context, _executemany):
        statements.append((statement, parameters))

    event.listen(test_engine, "before_cursor_execute", _capture)
    try:
        t0 = time.perf_counter()
        cursor_resp = client.get(
            "/inventory/",
            params={"limit": 20, "cursor": deep_cursor},
            headers=headers,
        )
        keyset_ms = (time.perf_counter() - t0) * 1000.0
    finally:
        event.remove(test_engine, "before_cursor_execute", _capture)

    # Deep offset above MAX_LEGACY_OFFSET is rejected with HTTP 422
    offset_resp = client.get(
        "/inventory/",
        params={"limit": 20, "offset": 4000},
        headers=headers,
    )
    expected_slice = db_session.scalars(
        select(models.Product)
        .order_by(models.Product.name.asc(), models.Product.id.asc())
        .offset(4000)
        .limit(20)
    ).all()
    expected_payload = [
        {"id": p.id, "name": p.name, "price": p.price, "stock": p.stock}
        for p in expected_slice
    ]

    assert cursor_resp.status_code == 200
    assert offset_resp.status_code == 422
    assert cursor_resp.json() == expected_payload
    assert cursor_resp.headers.get("x-has-more") == "true"
    assert cursor_resp.headers.get("x-next-cursor")

    product_selects = [(s, p) for s, p in statements if "FROM products" in s]
    assert len(product_selects) == 1
    sql_text, bound_params = product_selects[0]
    assert "(products.name, products.id) >" in sql_text
    if "OFFSET" in sql_text.upper():
        # SQLAlchemy's SQLite dialect emits LIMIT ? OFFSET ? with 0
        assert isinstance(bound_params, tuple)
        assert bound_params[-1] == 0, f"Unexpected non-zero OFFSET: {bound_params}"
    assert keyset_ms >= 0.0
