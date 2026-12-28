import asyncio
import math
import os
import subprocess
import sys
import threading
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, func, inspect, select, text
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import QueuePool

os.environ.setdefault("JWT_SECRET", "test-secret-key-for-sales-rollups-12345")

from app import auth, models, sales_rollups, schemas  # noqa: E402
from app.database import Base  # noqa: E402
from app.main import app, ensure_indexes, lifespan  # noqa: E402
from app.websockets import flush_broadcast_queue, sio  # noqa: E402
from tests.harness import (  # noqa: E402
    auth_headers,
    bind_app_database,
    isolated_db_env,
    isolated_sqlite_env,
    override_app_db,
)


@pytest.fixture
def rollup_env(tmp_path):
    db_file = tmp_path / "sales_rollups.db"
    with isolated_db_env(f"sqlite:///{db_file}") as (engine, TestingSessionLocal):
        with override_app_db(app, TestingSessionLocal):
            client = TestClient(app)
            yield engine, TestingSessionLocal, client


def _manager_headers(username: str = "rollup_mgr") -> dict[str, str]:
    return auth_headers(username, is_manager=True)


def _live_totals(db: Session) -> tuple[float, dict[str, list[tuple[str, float]]]]:
    dialect_name = db.get_bind().dialect.name
    raw_total = db.scalar(
        select(
            func.coalesce(
                func.sum(models.OrderItem.quantity * models.Product.price), 0.0
            )
        )
        .select_from(models.Order)
        .join(models.OrderItem, models.OrderItem.order_id == models.Order.id)
        .join(models.Product, models.Product.id == models.OrderItem.product_id)
        .where(models.Order.status != schemas.OrderStatus.CANCELLED.value)
    )
    by_type: dict[str, list[tuple[str, float]]] = {}
    for report_type in sales_rollups.PERIOD_REPORT_TYPES:
        bucket_col = sales_rollups.bucket_expression(dialect_name, report_type).label(
            "bucket"
        )
        rows = db.execute(
            select(
                bucket_col,
                func.sum(models.OrderItem.quantity * models.Product.price),
            )
            .select_from(models.Order)
            .join(models.OrderItem, models.OrderItem.order_id == models.Order.id)
            .join(models.Product, models.Product.id == models.OrderItem.product_id)
            .where(models.Order.status != schemas.OrderStatus.CANCELLED.value)
            .group_by(bucket_col)
            .order_by(bucket_col.desc())
        ).all()
        by_type[report_type] = [
            (
                sales_rollups.normalize_bucket_start(b)
                .isoformat()
                .replace("+00:00", "Z"),
                round(float(t or 0.0), 2),
            )
            for b, t in rows
        ]
    return round(float(raw_total or 0.0), 2), by_type


def _assert_endpoints_match_live(
    client: TestClient,
    session_factory: sessionmaker[Session],
    headers: dict[str, str],
) -> None:
    db = session_factory()
    try:
        expected_total, expected_by_type = _live_totals(db)
    finally:
        db.close()

    dash = client.get("/dashboard/summary", headers=headers)
    assert dash.status_code == 200
    assert dash.json()["totalSales"] == expected_total

    for report_type in sales_rollups.PERIOD_REPORT_TYPES:
        rep = client.get(f"/reports/{report_type}?limit=100", headers=headers)
        assert rep.status_code == 200
        actual = [(r["created_at"], r["total_sales"]) for r in rep.json()]
        assert actual == expected_by_type[report_type], (
            f"Mismatch for {report_type}: {actual} != {expected_by_type[report_type]}"
        )


def test_rollups_stay_exact_across_create_cancel_status_update_and_price_change(
    rollup_env,
):
    _, SessionLocal, client = rollup_env
    db = SessionLocal()
    try:
        mgr = models.User(
            username="rollup_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        espresso = models.Product(name="Espresso", price=3.25, stock=100)
        latte = models.Product(name="Latte", price=4.50, stock=100)
        db.add_all([mgr, espresso, latte])
        db.commit()
        espresso_id = espresso.id
        latte_id = latte.id
    finally:
        db.close()

    headers = _manager_headers()

    # 1. Create two orders via API
    r1 = client.post(
        "/orders/",
        json={
            "status": "pending",
            "items": [
                {"product_id": espresso_id, "quantity": 2},
                {"product_id": latte_id, "quantity": 1},
            ],
        },
        headers=headers,
    )
    assert r1.status_code == 200
    o1_id = r1.json()["id"]

    r2 = client.post(
        "/orders/",
        json={
            "status": "pending",
            "items": [{"product_id": espresso_id, "quantity": 3}],
        },
        headers=headers,
    )
    assert r2.status_code == 200
    o2_id = r2.json()["id"]

    # Total = (2*3.25 + 4.50) + (3*3.25) = 11.00 + 9.75 = 20.75
    _assert_endpoints_match_live(client, SessionLocal, headers)
    assert (
        client.get("/dashboard/summary", headers=headers).json()["totalSales"] == 20.75
    )

    # 2. Update Espresso price from 3.25 -> 4.00 (+0.75 * 5 qty = +3.75 => 24.50)
    up_price = client.put(
        f"/inventory/{espresso_id}",
        json={"name": "Espresso", "price": 4.00, "stock": 95},
        headers=headers,
    )
    assert up_price.status_code == 200
    _assert_endpoints_match_live(client, SessionLocal, headers)
    assert (
        client.get("/dashboard/summary", headers=headers).json()["totalSales"] == 24.5
    )

    # 3. Cancel order 1 via POST /orders/{id}/cancel
    #    Removes 2*4.00 + 4.50 = 12.50 -> 12.00
    c1 = client.post(f"/orders/{o1_id}/cancel", headers=headers)
    assert c1.status_code == 200
    _assert_endpoints_match_live(client, SessionLocal, headers)
    assert (
        client.get("/dashboard/summary", headers=headers).json()["totalSales"] == 12.0
    )

    # Repeat cancel is idempotent
    c1_again = client.post(f"/orders/{o1_id}/cancel", headers=headers)
    assert c1_again.status_code == 200
    _assert_endpoints_match_live(client, SessionLocal, headers)

    # 4. Update order 2 status: pending -> in_progress (no change),
    #    and verify PUT ?status=cancelled is rejected without mutating rollups
    u_prog = client.put(f"/orders/{o2_id}?status=in_progress", headers=headers)
    assert u_prog.status_code == 200
    assert (
        client.get("/dashboard/summary", headers=headers).json()["totalSales"] == 12.0
    )

    u_cancel_rejected = client.put(f"/orders/{o2_id}?status=cancelled", headers=headers)
    assert u_cancel_rejected.status_code == 400
    assert (
        client.get("/dashboard/summary", headers=headers).json()["totalSales"] == 12.0
    )

    # 5. Lower Espresso price to 2.50 -> affects active order 2 (3 * 2.50 = 7.50)
    #    and ignores cancelled order 1
    down_price = client.put(
        f"/inventory/{espresso_id}",
        json={"name": "Espresso", "price": 2.50, "stock": 95},
        headers=headers,
    )
    assert down_price.status_code == 200
    _assert_endpoints_match_live(client, SessionLocal, headers)
    assert client.get("/dashboard/summary", headers=headers).json()["totalSales"] == 7.5

    # 6. Cancel order 2 via POST /orders/{id}/cancel -> bucket reaches 0 -> excluded
    c2 = client.post(f"/orders/{o2_id}/cancel", headers=headers)
    assert c2.status_code == 200
    _assert_endpoints_match_live(client, SessionLocal, headers)
    assert client.get("/dashboard/summary", headers=headers).json()["totalSales"] == 0.0
    for rtype in sales_rollups.PERIOD_REPORT_TYPES:
        assert client.get(f"/reports/{rtype}", headers=headers).json() == []

    # 7. Create a new order and transition pending -> in_progress -> completed
    #    Bucket reappears with 2 * 2.50 = $5.00
    r3 = client.post(
        "/orders/",
        json={
            "status": "pending",
            "items": [{"product_id": espresso_id, "quantity": 2}],
        },
        headers=headers,
    )
    assert r3.status_code == 200
    o3_id = r3.json()["id"]
    assert (
        client.put(f"/orders/{o3_id}?status=in_progress", headers=headers).status_code
        == 200
    )
    assert (
        client.put(f"/orders/{o3_id}?status=completed", headers=headers).status_code
        == 200
    )
    _assert_endpoints_match_live(client, SessionLocal, headers)
    assert client.get("/dashboard/summary", headers=headers).json()["totalSales"] == 5.0


def test_idempotent_startup_backfill_and_legacy_schema_upgrade(tmp_path):
    legacy_db = tmp_path / "legacy_rollups.db"
    with isolated_sqlite_env(f"sqlite:///{legacy_db}", init_schema=False) as (
        engine,
        SessionLocal,
    ):
        # Simulate an older database with sales_reports missing active_order_count
        # and a non-unique ix_sales_reports_report_type_created_at index.
        with engine.begin() as conn:
            conn.execute(
                text(
                    """
                    CREATE TABLE users (
                        id INTEGER NOT NULL PRIMARY KEY,
                        username VARCHAR UNIQUE,
                        hashed_password VARCHAR,
                        is_manager BOOLEAN
                    )
                    """
                )
            )
            conn.execute(
                text(
                    """
                    CREATE TABLE products (
                        id INTEGER NOT NULL PRIMARY KEY,
                        name VARCHAR UNIQUE,
                        price FLOAT,
                        stock INTEGER
                    )
                    """
                )
            )
            conn.execute(
                text(
                    """
                    CREATE TABLE orders (
                        id INTEGER NOT NULL PRIMARY KEY,
                        user_id INTEGER REFERENCES users (id),
                        status VARCHAR,
                        created_at DATETIME
                    )
                    """
                )
            )
            conn.execute(
                text(
                    """
                    CREATE TABLE order_items (
                        id INTEGER NOT NULL PRIMARY KEY,
                        order_id INTEGER REFERENCES orders (id),
                        product_id INTEGER REFERENCES products (id),
                        quantity INTEGER
                    )
                    """
                )
            )
            conn.execute(
                text(
                    """
                    CREATE TABLE sales_reports (
                        id INTEGER NOT NULL PRIMARY KEY,
                        report_type VARCHAR,
                        total_sales FLOAT,
                        created_at DATETIME
                    )
                    """
                )
            )
            conn.execute(
                text(
                    "CREATE INDEX ix_sales_reports_report_type_created_at "
                    "ON sales_reports (report_type, created_at)"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO products (id, name, price, stock) "
                    "VALUES (1, 'Mocha', 5.0, 100)"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO orders (id, user_id, status, created_at) "
                    "VALUES (1, NULL, 'completed', '2026-08-10 12:00:00.000000'), "
                    "       (2, NULL, 'cancelled', '2026-08-11 12:00:00.000000')"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO order_items (id, order_id, product_id, quantity) "
                    "VALUES (1, 1, 1, 3), (2, 2, 1, 10)"
                )
            )

        with engine.begin() as conn:
            Base.metadata.create_all(bind=conn)
            ensure_indexes(bind_engine=conn)
            sales_rollups.ensure_sales_rollups(bind_engine=conn)

        inspector = inspect(engine)
        cols = {c["name"] for c in inspector.get_columns("sales_reports")}
        assert "active_order_count" in cols
        indexes = {idx["name"]: idx for idx in inspector.get_indexes("sales_reports")}
        assert indexes["ix_sales_reports_report_type_created_at"]["unique"]

        db = SessionLocal()
        try:
            lifetime = db.scalars(
                select(models.SalesReport).where(
                    models.SalesReport.report_type
                    == sales_rollups.LIFETIME_REPORT_TYPE,
                    models.SalesReport.created_at
                    == sales_rollups.LIFETIME_BUCKET_START,
                )
            ).one()
            assert lifetime.total_sales == 15.0
            assert lifetime.active_order_count == 1

            # Second backfill call is an idempotent no-op
            assert sales_rollups.backfill_sales_reports(db) is False
        finally:
            db.close()


def test_explain_query_plan_uses_sales_reports_index_without_scanning_orders(tmp_path):
    db_file = tmp_path / "explain_rollups.db"
    with isolated_sqlite_env(f"sqlite:///{db_file}") as (engine, _):
        dashboard_stmt = select(models.SalesReport.total_sales).where(
            models.SalesReport.report_type == sales_rollups.LIFETIME_REPORT_TYPE,
            models.SalesReport.created_at == sales_rollups.LIFETIME_BUCKET_START,
        )
        report_stmts = {
            rtype: (
                select(models.SalesReport)
                .where(
                    models.SalesReport.report_type == rtype,
                    models.SalesReport.active_order_count > 0,
                )
                .order_by(models.SalesReport.created_at.desc())
                .offset(0)
                .limit(21)
            )
            for rtype in sales_rollups.PERIOD_REPORT_TYPES
        }

        stmts: list[tuple[str, Any]] = [
            ("dashboard_total", dashboard_stmt),
            *report_stmts.items(),
        ]
        with engine.connect() as conn:
            for name, stmt in stmts:
                compiled = stmt.compile(
                    dialect=sqlite.dialect(),
                    compile_kwargs={"literal_binds": True},
                )
                plan_rows = conn.execute(
                    text(f"EXPLAIN QUERY PLAN {compiled}")
                ).fetchall()
                details = " | ".join(str(row[-1]) for row in plan_rows)
                assert "ix_sales_reports_report_type_created_at" in details, (
                    f"{name} did not use rollup index: {details}"
                )
                assert "TEMP B-TREE" not in details, (
                    f"{name} used a temp B-tree: {details}"
                )
                assert "orders" not in details.lower(), (
                    f"{name} scanned orders table: {details}"
                )
                assert "order_items" not in details.lower(), (
                    f"{name} scanned order_items table: {details}"
                )

                # Confirm clean PostgreSQL compilation without orders/order_items
                pg_sql = str(
                    stmt.compile(
                        dialect=postgresql.dialect(),
                        compile_kwargs={"literal_binds": True},
                    )
                )
                assert "FROM sales_reports" in pg_sql
                assert "orders" not in pg_sql.lower()
                assert "order_items" not in pg_sql.lower()

        # Confirm multi-row batch upsert SQL compiles cleanly for PostgreSQL
        pg_multi_bucket_upsert = str(
            sales_rollups._build_per_row_batch_upsert_sql(4).compile(
                dialect=postgresql.dialect()
            )
        )
        assert (
            "ON CONFLICT (report_type, created_at) DO UPDATE" in pg_multi_bucket_upsert
        )
        assert "excluded.total_sales" in pg_multi_bucket_upsert
        assert "excluded.active_order_count" in pg_multi_bucket_upsert


def test_concurrent_order_writes_and_cancellations_keep_rollups_exact(
    tmp_path, monkeypatch
):
    db_file = tmp_path / "concurrent_rollups.db"

    async def _noop_emit(*_args: Any, **_kwargs: Any) -> None:
        return None

    monkeypatch.setattr(sio, "emit", _noop_emit)

    with isolated_db_env(
        f"sqlite:///{db_file}",
        sqlite_connect_args={"timeout": 30.0},
        sqlite_wal=True,
        sqlite_synchronous_normal=True,
        sqlite_busy_timeout_ms=30000,
        poolclass=QueuePool,
        pool_size=5,
        max_overflow=10,
        pool_timeout=5.0,
    ) as (test_engine, TestSessionLocal):
        with bind_app_database(test_engine, TestSessionLocal):
            db = TestSessionLocal()
            try:
                mgr = models.User(
                    username="conc_mgr",
                    hashed_password=auth.get_password_hash("pw"),
                    is_manager=True,
                )
                p1 = models.Product(name="Americano", price=3.50, stock=500)
                p2 = models.Product(name="Cappuccino", price=4.75, stock=500)
                db.add_all([mgr, p1, p2])
                db.commit()
                p1_id, p2_id = p1.id, p2.id
            finally:
                db.close()

            headers = _manager_headers("conc_mgr")

            async def _exercise_concurrency() -> None:
                transport = httpx.ASGITransport(app=app)
                async with httpx.AsyncClient(
                    transport=transport, base_url="http://testserver"
                ) as client:
                    # 1. Create 16 orders concurrently
                    create_tasks = [
                        asyncio.create_task(
                            client.post(
                                "/orders/",
                                json={
                                    "status": "pending",
                                    "items": [
                                        {
                                            "product_id": p1_id,
                                            "quantity": (idx % 3) + 1,
                                        },
                                        {"product_id": p2_id, "quantity": 1},
                                    ],
                                },
                                headers=headers,
                            )
                        )
                        for idx in range(16)
                    ]
                    create_resps = await asyncio.gather(*create_tasks)
                    assert all(r.status_code == 200 for r in create_resps)
                    order_ids = [r.json()["id"] for r in create_resps]

                    # 2. Simultaneously cancel half of them AND create 8 more orders
                    cancel_tasks = [
                        asyncio.create_task(
                            client.post(f"/orders/{oid}/cancel", headers=headers)
                        )
                        for oid in order_ids[:8]
                    ]
                    more_create_tasks = [
                        asyncio.create_task(
                            client.post(
                                "/orders/",
                                json={
                                    "status": "pending",
                                    "items": [{"product_id": p2_id, "quantity": 2}],
                                },
                                headers=headers,
                            )
                        )
                        for _ in range(8)
                    ]
                    mixed_resps = await asyncio.gather(
                        *cancel_tasks, *more_create_tasks
                    )
                    assert all(r.status_code == 200 for r in mixed_resps)
                    await flush_broadcast_queue()

                    # 3. Verify dashboard and all report buckets match live SQL totals
                    dash = await client.get("/dashboard/summary", headers=headers)
                    assert dash.status_code == 200

                    check_db = TestSessionLocal()
                    try:
                        expected_total, expected_by_type = _live_totals(check_db)
                    finally:
                        check_db.close()

                    assert dash.json()["totalSales"] == expected_total
                    for rtype in sales_rollups.PERIOD_REPORT_TYPES:
                        rep = await client.get(
                            f"/reports/{rtype}?limit=100", headers=headers
                        )
                        assert rep.status_code == 200
                        actual = [
                            (r["created_at"], r["total_sales"]) for r in rep.json()
                        ]
                        assert actual == expected_by_type[rtype]

            asyncio.run(_exercise_concurrency())


def test_multi_day_price_update_reconciles_all_affected_buckets(rollup_env):
    _, SessionLocal, client = rollup_env
    db = SessionLocal()
    try:
        mgr = models.User(
            username="rollup_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        prod = models.Product(name="Matcha", price=5.00, stock=100)
        db.add_all([mgr, prod])
        db.flush()

        base = datetime(2026, 9, 28, 10, 0, 0, tzinfo=UTC)  # Monday
        for day_offset, qty, status in [
            (0, 2, "completed"),  # Sep 28 (Sep, week of Sep 28)
            (3, 1, "completed"),  # Oct 1 (Oct, week of Sep 28)
            (7, 4, "pending"),  # Oct 5 (Oct, week of Oct 5)
            (8, 10, "cancelled"),  # Oct 6 (cancelled - must be ignored)
        ]:
            o = models.Order(
                status=status,
                created_at=base + timedelta(days=day_offset),
            )
            db.add(o)
            db.flush()
            db.add(models.OrderItem(order_id=o.id, product_id=prod.id, quantity=qty))
        db.commit()
        prod_id = prod.id
        sales_rollups.backfill_sales_reports(db)
        db.commit()
    finally:
        db.close()

    headers = _manager_headers()
    _assert_endpoints_match_live(client, SessionLocal, headers)
    assert (
        client.get("/dashboard/summary", headers=headers).json()["totalSales"] == 35.0
    )

    # Change Matcha price from $5.00 to $6.25 -> (2+1+4=7) * 6.25 = $43.75
    resp = client.put(
        f"/inventory/{prod_id}",
        json={"name": "Matcha", "price": 6.25, "stock": 100},
        headers=headers,
    )
    assert resp.status_code == 200
    _assert_endpoints_match_live(client, SessionLocal, headers)
    assert (
        client.get("/dashboard/summary", headers=headers).json()["totalSales"] == 43.75
    )


def test_batch_sales_delta_upsert_compiles_for_sqlite_and_postgresql():
    batch_stmt = sales_rollups._build_per_row_batch_upsert_sql(3)
    for dialect in (sqlite.dialect(), postgresql.dialect()):
        compiled = batch_stmt.compile(dialect=dialect)
        compiled_sql = str(compiled)
        assert "INSERT INTO sales_reports" in compiled_sql
        assert "ON CONFLICT (report_type, created_at) DO UPDATE" in compiled_sql
        assert "excluded.total_sales" in compiled_sql
        assert "excluded.active_order_count" in compiled_sql
        for idx in range(3):
            assert f"report_type_{idx}" in compiled.params
            assert f"created_at_{idx}" in compiled.params
            assert f"sales_delta_{idx}" in compiled.params
            assert f"count_delta_{idx}" in compiled.params


def test_price_update_aggregates_daily_in_sql_and_batches_rollup_upserts(
    rollup_env, monkeypatch
):
    engine, SessionLocal, client = rollup_env
    active_days = 10
    orders_per_day = 6
    total_active_items = active_days * orders_per_day

    db = SessionLocal()
    try:
        mgr = models.User(
            username="rollup_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        prod = models.Product(name="Cold Brew", price=4.00, stock=500)
        db.add_all([mgr, prod])
        db.flush()

        # Span 10 distinct active days across 2 months and 3 ISO weeks
        base = datetime(2026, 9, 25, 8, 0, 0, tzinfo=UTC)
        for day_offset in range(active_days):
            for order_idx in range(orders_per_day):
                order = models.Order(
                    status="completed" if order_idx % 2 == 0 else "pending",
                    created_at=base
                    + timedelta(days=day_offset, hours=order_idx, minutes=15),
                )
                db.add(order)
                db.flush()
                db.add(
                    models.OrderItem(
                        order_id=order.id,
                        product_id=prod.id,
                        quantity=(order_idx % 3) + 1,
                    )
                )

        # Add cancelled orders on separate days that must be excluded
        for cancel_offset in range(10, 15):
            cancelled = models.Order(
                status="cancelled",
                created_at=base + timedelta(days=cancel_offset, hours=2),
            )
            db.add(cancelled)
            db.flush()
            db.add(
                models.OrderItem(
                    order_id=cancelled.id,
                    product_id=prod.id,
                    quantity=5,
                )
            )

        db.commit()
        prod_id = prod.id
        sales_rollups.backfill_sales_reports(db)
        db.commit()
    finally:
        db.close()

    headers = _manager_headers()
    _assert_endpoints_match_live(client, SessionLocal, headers)

    executed_statements: list[str] = []
    fetched_order_item_rows: list[int] = []
    orig_execute = Session.execute

    def _tracking_execute(
        self: Session, statement: Any, *args: Any, **kwargs: Any
    ) -> Any:
        result = orig_execute(self, statement, *args, **kwargs)
        stmt_text = str(statement)
        if "SELECT" in stmt_text.upper() and "order_items" in stmt_text.lower():
            orig_all = result.all

            def _counted_all() -> Any:
                rows = orig_all()
                fetched_order_item_rows.append(len(rows))
                return rows

            result.all = _counted_all  # type: ignore[method-assign]
        return result

    @event.listens_for(engine, "before_cursor_execute")
    def _record_sql(
        _conn: Any,
        _cursor: Any,
        statement: str,
        _params: Any,
        _ctx: Any,
        _executemany: bool,
    ) -> None:
        executed_statements.append(statement)

    monkeypatch.setattr(Session, "execute", _tracking_execute)
    try:
        resp = client.put(
            f"/inventory/{prod_id}",
            json={"name": "Cold Brew", "price": 5.50, "stock": 500},
            headers=headers,
        )
        assert resp.status_code == 200
    finally:
        event.remove(engine, "before_cursor_execute", _record_sql)

    # Price update commits without scanning order_items or upserting sales_reports
    put_order_item_selects = [
        stmt
        for stmt in executed_statements
        if "SELECT" in stmt.upper() and "order_items" in stmt.lower()
    ]
    assert put_order_item_selects == [], (
        "PUT /inventory should not scan order_items synchronously: "
        f"{put_order_item_selects}"
    )
    put_upsert_stmts = [
        stmt for stmt in executed_statements if "INSERT INTO sales_reports" in stmt
    ]
    assert put_upsert_stmts == [], (
        "PUT /inventory should not upsert sales_reports synchronously: "
        f"{put_upsert_stmts}"
    )
    assert any(
        "INSERT INTO sales_rollup_outbox" in stmt for stmt in executed_statements
    ), "PUT /inventory must record a price-change event in sales_rollup_outbox"

    # Drain the outbox and verify 1 grouped query and 1 batched upsert
    executed_statements.clear()
    fetched_order_item_rows.clear()
    event.listen(engine, "before_cursor_execute", _record_sql)
    try:
        drained = sales_rollups.flush_sales_rollup_outbox(SessionLocal)
        assert drained == 1
    finally:
        event.remove(engine, "before_cursor_execute", _record_sql)

    order_item_selects = [
        stmt
        for stmt in executed_statements
        if "SELECT" in stmt.upper() and "order_items" in stmt.lower()
    ]
    assert len(order_item_selects) == 1, (
        f"Expected 1 grouped order_items query, got {len(order_item_selects)}"
    )
    assert "GROUP BY" in order_item_selects[0].upper(), (
        f"Expected GROUP BY in order_items query: {order_item_selects[0]}"
    )
    assert fetched_order_item_rows == [active_days], (
        f"Expected {active_days} grouped daily rows (< {total_active_items} items), "
        f"got {fetched_order_item_rows}"
    )

    upsert_stmts = [
        stmt for stmt in executed_statements if "INSERT INTO sales_reports" in stmt
    ]
    # 10 daily + 3 weekly + 2 monthly + 1 lifetime = 16 buckets -> 1 batched upsert
    expected_upserts = math.ceil(16 / sales_rollups.ROLLUP_UPSERT_BATCH_SIZE)
    assert len(upsert_stmts) == expected_upserts, (
        f"Expected {expected_upserts} batched upsert statement(s), "
        f"got {len(upsert_stmts)}"
    )

    _assert_endpoints_match_live(client, SessionLocal, headers)


def test_apply_coalesced_bucket_deltas_chunks_in_deterministic_lock_order(rollup_env):
    engine, SessionLocal, _ = rollup_env
    db = SessionLocal()
    try:
        prod = models.Product(name="Flat White", price=4.00, stock=100)
        db.add(prod)
        db.flush()

        base = datetime(2026, 9, 28, 10, 0, 0, tzinfo=UTC)
        day_starts: list[datetime] = []
        for offset in range(5):
            dt = base + timedelta(days=offset)
            day_starts.append(datetime(dt.year, dt.month, dt.day, tzinfo=UTC))
            order = models.Order(status="completed", created_at=dt)
            db.add(order)
            db.flush()
            db.add(models.OrderItem(order_id=order.id, product_id=prod.id, quantity=1))

        db.commit()
        sales_rollups.backfill_sales_reports(db)
        db.commit()

        # Deliberately pass unsorted buckets plus a zero-delta entry
        bucket_deltas: dict[tuple[str, datetime], tuple[float, int]] = {
            (sales_rollups.LIFETIME_REPORT_TYPE, sales_rollups.LIFETIME_BUCKET_START): (
                5.0,
                0,
            ),
            ("monthly", datetime(2026, 10, 1, tzinfo=UTC)): (2.0, 0),
            ("monthly", datetime(2026, 9, 1, tzinfo=UTC)): (3.0, 0),
            ("weekly", datetime(2026, 9, 28, tzinfo=UTC)): (5.0, 0),
            ("daily", day_starts[4]): (1.0, 0),
            ("daily", day_starts[0]): (1.0, 0),
            ("daily", day_starts[2]): (0.0, 0),  # zero delta must be skipped
            ("daily", day_starts[1]): (1.0, 0),
            ("daily", day_starts[3]): (1.0, 0),
        }

        upsert_calls: list[tuple[str, Any]] = []

        @event.listens_for(engine, "before_cursor_execute")
        def _capture_upserts(
            _conn: Any,
            _cursor: Any,
            statement: str,
            parameters: Any,
            _ctx: Any,
            _executemany: bool,
        ) -> None:
            if "INSERT INTO sales_reports" in statement:
                upsert_calls.append((statement, parameters))

        try:
            sales_rollups._apply_coalesced_bucket_deltas(
                db, bucket_deltas, batch_size=3
            )
            db.commit()
        finally:
            event.remove(engine, "before_cursor_execute", _capture_upserts)

        # 8 non-zero buckets with batch_size=3 -> ceil(8 / 3) = 3 statements
        assert len(upsert_calls) == math.ceil(8 / 3)

        # Verify deterministic lock order (ROLLUP_TYPE_RANK, created_at) across chunks
        observed_order: list[tuple[str, datetime]] = []
        for _stmt, params in upsert_calls:
            if isinstance(params, dict):
                idx = 0
                while f"report_type_{idx}" in params:
                    observed_order.append(
                        (
                            params[f"report_type_{idx}"],
                            sales_rollups.normalize_bucket_start(
                                params[f"created_at_{idx}"]
                            ),
                        )
                    )
                    idx += 1
            else:
                for pos in range(0, len(params), 4):
                    observed_order.append(
                        (
                            params[pos],
                            sales_rollups.normalize_bucket_start(params[pos + 1]),
                        )
                    )

        expected_order = sorted(
            (
                key
                for key, (sales_delta, count_delta) in bucket_deltas.items()
                if sales_delta != 0.0 or count_delta != 0
            ),
            key=lambda key: (sales_rollups.ROLLUP_TYPE_RANK[key[0]], key[1]),
        )
        assert observed_order == expected_order

        # Verify updated lifetime total: 5 * 4.00 + 5.00 = 25.00
        lifetime = db.scalars(
            select(models.SalesReport).where(
                models.SalesReport.report_type == sales_rollups.LIFETIME_REPORT_TYPE,
                models.SalesReport.created_at == sales_rollups.LIFETIME_BUCKET_START,
            )
        ).one()
        assert lifetime.total_sales == 25.0
    finally:
        db.close()


def test_app_main_imports_cleanly(tmp_path):
    backend_dir = Path(__file__).resolve().parents[1]
    env = {
        **os.environ,
        "DATABASE_URL": f"sqlite:///{tmp_path / 'import_check.db'}",
        "JWT_SECRET": "test-secret-key-for-import-check-12345",
        "PYTHONPATH": str(backend_dir),
    }
    res = subprocess.run(
        [sys.executable, "-c", "import app.main"],
        cwd=backend_dir,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, f"Importing app.main failed: {res.stderr}"


def test_apply_coalesced_bucket_deltas_orm_fallback(rollup_env, monkeypatch):
    engine, SessionLocal, _ = rollup_env
    db = SessionLocal()
    try:
        prod = models.Product(name="Cortado", price=4.00, stock=100)
        db.add(prod)
        db.flush()

        base = datetime(2026, 9, 28, 10, 0, 0, tzinfo=UTC)
        day_starts: list[datetime] = []
        for offset in range(3):
            dt = base + timedelta(days=offset)
            day_starts.append(datetime(dt.year, dt.month, dt.day, tzinfo=UTC))
            order = models.Order(status="completed", created_at=dt)
            db.add(order)
            db.flush()
            db.add(models.OrderItem(order_id=order.id, product_id=prod.id, quantity=1))

        db.commit()
        sales_rollups.backfill_sales_reports(db)
        db.commit()

        missing_day = datetime(2026, 10, 5, tzinfo=UTC)
        bucket_deltas: dict[tuple[str, datetime], tuple[float, int]] = {
            (sales_rollups.LIFETIME_REPORT_TYPE, sales_rollups.LIFETIME_BUCKET_START): (
                3.0,
                0,
            ),
            ("monthly", datetime(2026, 9, 1, tzinfo=UTC)): (3.0, 0),
            ("weekly", datetime(2026, 9, 28, tzinfo=UTC)): (3.0, 0),
            ("daily", day_starts[2]): (1.5, 0),
            ("daily", day_starts[0]): (1.5, 0),
            ("daily", day_starts[1]): (0.0, 0),  # zero delta must be skipped
            ("daily", missing_day): (2.0, 0),  # missing bucket with order_count_delta=0
        }

        observed_calls: list[tuple[str, datetime, float, int]] = []
        real_upsert_orm = sales_rollups._upsert_rollup_bucket_orm

        def _spy_upsert_orm(
            session: Session,
            report_type: str,
            bucket_start: datetime,
            sales_delta: float,
            order_count_delta: int,
        ) -> None:
            observed_calls.append(
                (report_type, bucket_start, sales_delta, order_count_delta)
            )
            real_upsert_orm(
                session,
                report_type=report_type,
                bucket_start=bucket_start,
                sales_delta=sales_delta,
                order_count_delta=order_count_delta,
            )

        monkeypatch.setattr(engine.dialect, "name", "mysql")
        monkeypatch.setattr(sales_rollups, "_upsert_rollup_bucket_orm", _spy_upsert_orm)

        sales_rollups._apply_coalesced_bucket_deltas(db, bucket_deltas)
        db.commit()

        expected_order = sorted(
            (
                key
                for key, (sales_delta, count_delta) in bucket_deltas.items()
                if sales_delta != 0.0 or count_delta != 0
            ),
            key=lambda key: (sales_rollups.ROLLUP_TYPE_RANK[key[0]], key[1]),
        )
        assert [(rt, bs) for rt, bs, _, _ in observed_calls] == expected_order
        assert all(count_delta == 0 for _, _, _, count_delta in observed_calls)
        assert ("daily", day_starts[1]) not in [
            (rt, bs) for rt, bs, _, _ in observed_calls
        ]

        # Existing buckets should be incremented by their deltas with count unchanged
        lifetime = db.scalars(
            select(models.SalesReport).where(
                models.SalesReport.report_type == sales_rollups.LIFETIME_REPORT_TYPE,
                models.SalesReport.created_at == sales_rollups.LIFETIME_BUCKET_START,
            )
        ).one()
        assert lifetime.total_sales == 15.0
        assert lifetime.active_order_count == 3

        day0 = db.scalars(
            select(models.SalesReport).where(
                models.SalesReport.report_type == "daily",
                models.SalesReport.created_at == day_starts[0],
            )
        ).one()
        assert day0.total_sales == 5.5
        assert day0.active_order_count == 1

        # Zero-delta bucket should remain unchanged
        day1 = db.scalars(
            select(models.SalesReport).where(
                models.SalesReport.report_type == "daily",
                models.SalesReport.created_at == day_starts[1],
            )
        ).one()
        assert day1.total_sales == 4.0
        assert day1.active_order_count == 1

        # Missing bucket with order_count_delta=0 initializes total_sales & count to 0
        missing = db.scalars(
            select(models.SalesReport).where(
                models.SalesReport.report_type == "daily",
                models.SalesReport.created_at == missing_day,
            )
        ).one()
        assert missing.total_sales == 0.0
        assert missing.active_order_count == 0
    finally:
        db.close()


def _count_outbox_drain_queries(
    engine: Any,
    session_factory: sessionmaker[Session],
    *,
    batch_size: int = sales_rollups.OUTBOX_BATCH_SIZE,
) -> tuple[int, list[str], list[str]]:
    """Drain the outbox and return (processed, union_all_stmts, order_item_selects)."""
    executed_statements: list[str] = []

    @event.listens_for(engine, "before_cursor_execute")
    def _record_sql(
        _conn: Any,
        _cursor: Any,
        statement: str,
        _params: Any,
        _ctx: Any,
        _executemany: bool,
    ) -> None:
        executed_statements.append(statement)

    try:
        processed = sales_rollups.flush_sales_rollup_outbox(
            session_factory, batch_size=batch_size
        )
    finally:
        event.remove(engine, "before_cursor_execute", _record_sql)

    union_all_stmts = [
        stmt for stmt in executed_statements if "UNION ALL" in stmt.upper()
    ]
    order_item_selects = [
        stmt
        for stmt in executed_statements
        if "SELECT" in stmt.upper() and "order_items" in stmt.lower()
    ]
    return processed, union_all_stmts, order_item_selects


def test_twenty_same_product_price_edits_coalesce_to_single_history_scan(rollup_env):
    engine, SessionLocal, client = rollup_env
    db = SessionLocal()
    try:
        mgr = models.User(
            username="rollup_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        prod = models.Product(name="Pour Over", price=4.00, stock=200)
        db.add_all([mgr, prod])
        db.flush()

        base = datetime(2026, 9, 25, 9, 0, 0, tzinfo=UTC)
        for day_offset in range(5):
            order = models.Order(
                status="completed",
                created_at=base + timedelta(days=day_offset),
            )
            db.add(order)
            db.flush()
            db.add(
                models.OrderItem(
                    order_id=order.id,
                    product_id=prod.id,
                    quantity=day_offset + 1,
                )
            )
        cancelled = models.Order(
            status="cancelled", created_at=base + timedelta(days=6)
        )
        db.add(cancelled)
        db.flush()
        db.add(models.OrderItem(order_id=cancelled.id, product_id=prod.id, quantity=9))

        db.commit()
        prod_id = prod.id
        sales_rollups.backfill_sales_reports(db)
        db.commit()
    finally:
        db.close()

    headers = _manager_headers()
    for step in range(1, 21):
        new_price = round(4.00 + step * 0.15, 2)
        resp = client.put(
            f"/inventory/{prod_id}",
            json={"name": "Pour Over", "price": new_price, "stock": 200},
            headers=headers,
        )
        assert resp.status_code == 200

    processed, union_all_stmts, order_item_selects = _count_outbox_drain_queries(
        engine, SessionLocal
    )
    assert processed == 20
    assert len(union_all_stmts) == 1, (
        f"Expected 1 UNION ALL history scan, got {len(union_all_stmts)}"
    )
    assert len(order_item_selects) == 1
    _assert_endpoints_match_live(client, SessionLocal, headers)


def test_twenty_distinct_product_price_edits_batch_into_single_grouped_scan(rollup_env):
    engine, SessionLocal, client = rollup_env
    db = SessionLocal()
    try:
        mgr = models.User(
            username="rollup_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        products = [
            models.Product(name=f"Menu Item {idx}", price=3.00 + idx * 0.25, stock=100)
            for idx in range(1, 21)
        ]
        db.add(mgr)
        db.add_all(products)
        db.flush()

        base = datetime(2026, 10, 1, 8, 0, 0, tzinfo=UTC)
        for idx, prod in enumerate(products):
            order = models.Order(
                status="completed",
                created_at=base + timedelta(days=idx % 7, hours=idx % 5),
            )
            db.add(order)
            db.flush()
            db.add(
                models.OrderItem(
                    order_id=order.id,
                    product_id=prod.id,
                    quantity=(idx % 4) + 1,
                )
            )
        db.commit()
        product_specs = [(p.id, p.name, p.price) for p in products]
        sales_rollups.backfill_sales_reports(db)
        db.commit()
    finally:
        db.close()

    headers = _manager_headers()
    for pid, name, old_price in product_specs:
        resp = client.put(
            f"/inventory/{pid}",
            json={"name": name, "price": round(old_price + 0.75, 2), "stock": 100},
            headers=headers,
        )
        assert resp.status_code == 200

    processed, union_all_stmts, order_item_selects = _count_outbox_drain_queries(
        engine, SessionLocal
    )
    assert processed == 20
    assert len(union_all_stmts) == 1, (
        f"Expected 1 grouped UNION ALL scan for 20 products, got {len(union_all_stmts)}"
    )
    assert "GROUP BY" in union_all_stmts[0].upper()
    assert len(order_item_selects) == 1
    _assert_endpoints_match_live(client, SessionLocal, headers)


@pytest.mark.parametrize("batch_size", [sales_rollups.OUTBOX_BATCH_SIZE, 2])
def test_interleaved_price_changes_and_order_deltas_preserve_exact_totals(
    rollup_env, batch_size
):
    engine, SessionLocal, client = rollup_env
    db = SessionLocal()
    try:
        mgr = models.User(
            username="rollup_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        espresso = models.Product(name="Espresso", price=3.00, stock=100)
        latte = models.Product(name="Latte", price=4.50, stock=100)
        db.add_all([mgr, espresso, latte])
        db.flush()

        # Historical active order on an earlier day before the interleaved burst
        hist_order = models.Order(
            status="completed",
            created_at=datetime(2026, 9, 28, 10, 0, 0, tzinfo=UTC),
        )
        db.add(hist_order)
        db.flush()
        db.add_all(
            [
                models.OrderItem(
                    order_id=hist_order.id, product_id=espresso.id, quantity=2
                ),
                models.OrderItem(
                    order_id=hist_order.id, product_id=latte.id, quantity=1
                ),
            ]
        )
        db.commit()
        espresso_id, latte_id = espresso.id, latte.id
        sales_rollups.backfill_sales_reports(db)
        db.commit()
    finally:
        db.close()

    headers = _manager_headers()

    # Interleaved sequence before draining:
    # 1. price_change (Espresso 3.00 -> 4.25, +1.25)
    assert (
        client.put(
            f"/inventory/{espresso_id}",
            json={"name": "Espresso", "price": 4.25, "stock": 100},
            headers=headers,
        ).status_code
        == 200
    )

    # 2. order_delta create (Order A: 3x Espresso @ 4.25 + 2x Latte @ 4.50)
    r_a = client.post(
        "/orders/",
        json={
            "status": "pending",
            "items": [
                {"product_id": espresso_id, "quantity": 3},
                {"product_id": latte_id, "quantity": 2},
            ],
        },
        headers=headers,
    )
    assert r_a.status_code == 200
    order_a_id = r_a.json()["id"]

    # 3. price_change (Espresso 4.25 -> 5.00, +0.75; Latte 4.50 -> 5.25, +0.75)
    assert (
        client.put(
            f"/inventory/{espresso_id}",
            json={"name": "Espresso", "price": 5.00, "stock": 97},
            headers=headers,
        ).status_code
        == 200
    )
    assert (
        client.put(
            f"/inventory/{latte_id}",
            json={"name": "Latte", "price": 5.25, "stock": 98},
            headers=headers,
        ).status_code
        == 200
    )

    # 4. order_delta cancel (Cancel Order A @ new prices) + create Order B
    assert (
        client.post(f"/orders/{order_a_id}/cancel", headers=headers).status_code == 200
    )
    r_b = client.post(
        "/orders/",
        json={
            "status": "pending",
            "items": [{"product_id": espresso_id, "quantity": 4}],
        },
        headers=headers,
    )
    assert r_b.status_code == 200

    # 5. price_change (Espresso 5.00 -> 4.50, -0.50)
    assert (
        client.put(
            f"/inventory/{espresso_id}",
            json={"name": "Espresso", "price": 4.50, "stock": 96},
            headers=headers,
        ).status_code
        == 200
    )

    processed, union_all_stmts, order_item_selects = _count_outbox_drain_queries(
        engine, SessionLocal, batch_size=batch_size
    )
    assert processed == 7
    if batch_size >= processed:
        assert len(union_all_stmts) == 1
        # 1 batched UNION ALL + 1 targeted order_items lookup for interleaved orders
        assert len(order_item_selects) == 2

    _assert_endpoints_match_live(client, SessionLocal, headers)


def test_reverting_price_edits_skip_history_scan_with_and_without_interleaved_order(
    rollup_env,
):
    engine, SessionLocal, client = rollup_env
    db = SessionLocal()
    try:
        mgr = models.User(
            username="rollup_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        prod = models.Product(name="Macchiato", price=4.00, stock=100)
        db.add_all([mgr, prod])
        db.flush()

        hist = models.Order(
            status="completed",
            created_at=datetime(2026, 9, 29, 12, 0, 0, tzinfo=UTC),
        )
        db.add(hist)
        db.flush()
        db.add(models.OrderItem(order_id=hist.id, product_id=prod.id, quantity=3))
        db.commit()
        prod_id = prod.id
        sales_rollups.backfill_sales_reports(db)
        db.commit()
    finally:
        db.close()

    headers = _manager_headers()

    # Case 1: +1.00 then -1.00 without interleaved order -> 0 history scans, 0 lookups
    assert (
        client.put(
            f"/inventory/{prod_id}",
            json={"name": "Macchiato", "price": 5.00, "stock": 100},
            headers=headers,
        ).status_code
        == 200
    )
    assert (
        client.put(
            f"/inventory/{prod_id}",
            json={"name": "Macchiato", "price": 4.00, "stock": 100},
            headers=headers,
        ).status_code
        == 200
    )
    processed, union_all_stmts, order_item_selects = _count_outbox_drain_queries(
        engine, SessionLocal
    )
    assert processed == 2
    assert union_all_stmts == []
    assert order_item_selects == []
    _assert_endpoints_match_live(client, SessionLocal, headers)

    # Case 2: +1.00 -> order create -> -1.00 -> 0 UNION ALL scans, 1 targeted lookup
    assert (
        client.put(
            f"/inventory/{prod_id}",
            json={"name": "Macchiato", "price": 5.00, "stock": 100},
            headers=headers,
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/orders/",
            json={
                "status": "pending",
                "items": [{"product_id": prod_id, "quantity": 2}],
            },
            headers=headers,
        ).status_code
        == 200
    )
    assert (
        client.put(
            f"/inventory/{prod_id}",
            json={"name": "Macchiato", "price": 4.00, "stock": 98},
            headers=headers,
        ).status_code
        == 200
    )
    processed, union_all_stmts, order_item_selects = _count_outbox_drain_queries(
        engine, SessionLocal
    )
    assert processed == 3
    assert union_all_stmts == []
    assert len(order_item_selects) == 1
    _assert_endpoints_match_live(client, SessionLocal, headers)


def test_batched_products_daily_quantities_sql_dialects_indexes_and_chunking(
    rollup_env,
    tmp_path,
):
    engine, SessionLocal, _ = rollup_env

    # Verify SQLite and PostgreSQL dialect compilation
    for dialect_name, dialect_obj in (
        ("sqlite", sqlite.dialect()),
        ("postgresql", postgresql.dialect()),
    ):
        stmt = sales_rollups._build_products_daily_quantities_stmt(
            dialect_name, product_ids=[1, 2, 3], after_event_id=42
        )
        compiled_sql = str(
            stmt.compile(dialect=dialect_obj, compile_kwargs={"literal_binds": True})
        )
        assert "UNION ALL" in compiled_sql.upper()
        assert "GROUP BY" in compiled_sql.upper()
        assert "IN (1, 2, 3)" in compiled_sql

    # Verify SQLite EXPLAIN QUERY PLAN uses expected covering/outbox indexes
    sqlite_stmt = sales_rollups._build_products_daily_quantities_stmt(
        "sqlite", product_ids=[1, 2, 3], after_event_id=42
    )
    compiled_sqlite = sqlite_stmt.compile(
        dialect=sqlite.dialect(), compile_kwargs={"literal_binds": True}
    )
    with isolated_sqlite_env(tmp_path / "explain_batched_products.db") as (
        sqlite_engine,
        _,
    ):
        with sqlite_engine.connect() as conn:
            plan_rows = conn.execute(
                text(f"EXPLAIN QUERY PLAN {compiled_sqlite}")
            ).fetchall()
    plan_text = " | ".join(str(row[-1]) for row in plan_rows)
    assert "ix_order_items_product_id_order_id_quantity" in plan_text, plan_text
    assert "ix_sales_rollup_outbox_event_type_id" in plan_text, plan_text

    # Verify chunking splits IN (...) clauses when exceeding chunk_size
    db = SessionLocal()
    try:
        products = [
            models.Product(name=f"Chunked {idx}", price=2.50, stock=50)
            for idx in range(5)
        ]
        db.add_all(products)
        db.flush()
        order = models.Order(
            status="completed",
            created_at=datetime(2026, 10, 10, 10, 0, 0, tzinfo=UTC),
        )
        db.add(order)
        db.flush()
        for idx, prod in enumerate(products, start=1):
            db.add(
                models.OrderItem(order_id=order.id, product_id=prod.id, quantity=idx)
            )
        db.commit()

        product_ids = [p.id for p in products]
        union_queries: list[str] = []

        @event.listens_for(engine, "before_cursor_execute")
        def _count_unions(
            _conn: Any,
            _cursor: Any,
            statement: str,
            _params: Any,
            _ctx: Any,
            _executemany: bool,
        ) -> None:
            if "UNION ALL" in statement.upper():
                union_queries.append(statement)

        try:
            chunked_result = sales_rollups._compute_products_daily_quantities(
                db, product_ids=product_ids, after_event_id=0, chunk_size=2
            )
        finally:
            event.remove(engine, "before_cursor_execute", _count_unions)

        assert len(union_queries) == math.ceil(len(product_ids) / 2)
        unchunked_result = sales_rollups._compute_products_daily_quantities(
            db, product_ids=product_ids, after_event_id=0
        )
        assert chunked_result == unchunked_result
    finally:
        db.close()


def test_lifespan_starts_background_rollup_worker_and_flushes_on_shutdown(
    tmp_path, monkeypatch
):
    db_file = tmp_path / "lifespan_rollups.db"
    monkeypatch.setattr(sales_rollups, "ROLLUP_WORKER_COALESCE_DELAY_SECONDS", 0.01)
    monkeypatch.setattr(sales_rollups, "ROLLUP_WORKER_POLL_INTERVAL_SECONDS", 60.0)

    with isolated_db_env(
        f"sqlite:///{db_file}",
        sqlite_connect_args={"timeout": 30.0},
        sqlite_wal=True,
        sqlite_busy_timeout_ms=30000,
        poolclass=QueuePool,
        pool_size=5,
        max_overflow=5,
        pool_timeout=5.0,
    ) as (test_engine, TestSessionLocal):
        with bind_app_database(test_engine, TestSessionLocal):
            now = datetime(2026, 10, 1, 12, 0, 0, tzinfo=UTC)

            async def _exercise_lifespan() -> None:
                loop = asyncio.get_running_loop()
                async with lifespan(app):
                    state = sales_rollups._loop_worker_states.get(loop)
                    assert state is not None
                    assert state.worker_task is not None
                    assert not state.worker_task.done()

                    # 1. Enqueue event and wake worker -> drained in background
                    db = TestSessionLocal()
                    try:
                        sales_rollups.enqueue_order_sales_delta(
                            db,
                            order_id=None,
                            created_at=now,
                            sales_delta=12.50,
                            order_count_delta=1,
                        )
                        db.commit()
                    finally:
                        db.close()

                    sales_rollups.notify_rollup_worker()

                    deadline = time.monotonic() + 5.0
                    drained_in_bg = False
                    while time.monotonic() < deadline:
                        check_db = TestSessionLocal()
                        try:
                            total = check_db.scalar(
                                select(models.SalesReport.total_sales).where(
                                    models.SalesReport.report_type
                                    == sales_rollups.LIFETIME_REPORT_TYPE,
                                    models.SalesReport.created_at
                                    == sales_rollups.LIFETIME_BUCKET_START,
                                )
                            )
                            if total is not None and math.isclose(
                                float(total), 12.50, abs_tol=1e-6
                            ):
                                drained_in_bg = True
                                break
                        finally:
                            check_db.close()
                        await asyncio.sleep(0.02)

                    assert drained_in_bg, (
                        "Background rollup worker did not drain enqueued event"
                    )

                    # 2. Enqueue another event without waking; shutdown must flush it
                    db2 = TestSessionLocal()
                    try:
                        sales_rollups.enqueue_order_sales_delta(
                            db2,
                            order_id=None,
                            created_at=now,
                            sales_delta=7.50,
                            order_count_delta=1,
                        )
                        db2.commit()
                    finally:
                        db2.close()

                # Worker stopped and final flush applied the second event
                assert sales_rollups._loop_worker_states.get(loop) is None
                verify_db = TestSessionLocal()
                try:
                    assert not sales_rollups.has_pending_outbox_events(verify_db)
                    lifetime_total = verify_db.scalar(
                        select(models.SalesReport.total_sales).where(
                            models.SalesReport.report_type
                            == sales_rollups.LIFETIME_REPORT_TYPE,
                            models.SalesReport.created_at
                            == sales_rollups.LIFETIME_BUCKET_START,
                        )
                    )
                    assert lifetime_total is not None
                    assert math.isclose(float(lifetime_total), 20.0, abs_tol=1e-6)
                finally:
                    verify_db.close()

            asyncio.run(_exercise_lifespan())


def test_concurrent_analytics_reads_are_non_blocking_bounded_and_wake_worker(
    tmp_path, monkeypatch
):
    db_file = tmp_path / "concurrent_backlog_reads.db"
    with isolated_db_env(
        f"sqlite:///{db_file}",
        sqlite_connect_args={"timeout": 30.0},
        sqlite_wal=True,
        sqlite_synchronous_normal=True,
        sqlite_busy_timeout_ms=30000,
        poolclass=QueuePool,
        pool_size=10,
        max_overflow=10,
        pool_timeout=5.0,
    ) as (test_engine, TestSessionLocal):
        with bind_app_database(test_engine, TestSessionLocal):
            db = TestSessionLocal()
            try:
                mgr = models.User(
                    username="backlog_mgr",
                    hashed_password=auth.get_password_hash("pw"),
                    is_manager=True,
                )
                db.add(mgr)
                db.commit()

                now = datetime(2026, 10, 1, 12, 0, 0, tzinfo=UTC)
                for _ in range(1230):
                    sales_rollups.enqueue_order_sales_delta(
                        db,
                        order_id=None,
                        created_at=now,
                        sales_delta=4.0,
                        order_count_delta=1,
                    )
                db.commit()
            finally:
                db.close()

            headers = _manager_headers("backlog_mgr")

            real_lock = sales_rollups._get_sqlite_drain_lock(test_engine)
            wait_times_ms: list[float] = []
            blocking_flags: list[bool] = []
            lock_guard = threading.Lock()

            class _SpyLock:
                def acquire(self, blocking: bool = True, timeout: float = -1) -> bool:
                    t0 = time.perf_counter()
                    if timeout == -1:
                        acquired = real_lock.acquire(blocking=blocking)
                    else:
                        acquired = real_lock.acquire(blocking=blocking, timeout=timeout)
                    elapsed_ms = (time.perf_counter() - t0) * 1000.0
                    with lock_guard:
                        blocking_flags.append(blocking)
                        wait_times_ms.append(elapsed_ms)
                    return acquired

                def release(self) -> None:
                    real_lock.release()

            spy_lock = _SpyLock()
            monkeypatch.setattr(
                sales_rollups, "_get_sqlite_drain_lock", lambda _bind: spy_lock
            )

            drain_calls: list[dict[str, Any]] = []
            batches_per_call: list[int] = []
            orig_drain = sales_rollups.drain_sales_rollup_outbox
            orig_batch = sales_rollups._process_outbox_batch_with_status
            thread_batches = threading.local()

            def _spy_batch(*args: Any, **kwargs: Any) -> tuple[int, bool]:
                processed, acquired = orig_batch(*args, **kwargs)
                if processed > 0:
                    thread_batches.count = getattr(thread_batches, "count", 0) + 1
                return processed, acquired

            def _spy_drain(*args: Any, **kwargs: Any) -> int:
                thread_batches.count = 0
                drain_calls.append(dict(kwargs))
                try:
                    return orig_drain(*args, **kwargs)
                finally:
                    batches_per_call.append(getattr(thread_batches, "count", 0))

            notify_calls = 0
            notify_guard = threading.Lock()
            orig_notify = sales_rollups.notify_rollup_worker

            def _spy_notify() -> None:
                nonlocal notify_calls
                with notify_guard:
                    notify_calls += 1
                orig_notify()

            monkeypatch.setattr(
                sales_rollups, "_process_outbox_batch_with_status", _spy_batch
            )
            monkeypatch.setattr(sales_rollups, "drain_sales_rollup_outbox", _spy_drain)
            monkeypatch.setattr(sales_rollups, "notify_rollup_worker", _spy_notify)

            endpoints = [
                "/api/dashboard/summary",
                "/api/reports/daily",
                "/api/reports/weekly",
                "/api/reports/monthly",
                "/api/dashboard/summary",
                "/api/reports/daily",
            ]

            async def _run_concurrent_reads() -> None:
                transport = httpx.ASGITransport(app=app)
                async with httpx.AsyncClient(
                    transport=transport, base_url="http://testserver"
                ) as client:
                    resps = await asyncio.gather(
                        *(client.get(url, headers=headers) for url in endpoints)
                    )
                    assert all(r.status_code == 200 for r in resps)

            asyncio.run(_run_concurrent_reads())

            assert len(drain_calls) == len(endpoints)
            assert all(call.get("non_blocking") is True for call in drain_calls)
            assert all(call.get("max_batches") == 1 for call in drain_calls)
            assert all(not blocking for blocking in blocking_flags)
            assert all(wait_ms <= 10.0 for wait_ms in wait_times_ms), (
                f"Observed blocking lock wait(s): {wait_times_ms}"
            )
            assert max(batches_per_call) <= 1, (
                f"Expected at most 1 sync batch per request, got {batches_per_call}"
            )
            assert notify_calls >= 1, (
                "Expected read-path catch-up to wake the background rollup worker"
            )

            # Backlog remains for the worker rather than draining all 1,230 sync
            check_db = TestSessionLocal()
            try:
                remaining = check_db.scalar(
                    select(func.count(models.SalesRollupOutbox.id))
                )
                assert remaining is not None and remaining > 0
            finally:
                check_db.close()


def test_sqlite_empty_outbox_reads_skip_outbox_select_until_local_enqueue(rollup_env):
    engine, SessionLocal, client = rollup_env
    if engine.dialect.name != "sqlite":
        pytest.skip("SQLite clean-outbox hint test only applies to SQLite")

    db = SessionLocal()
    try:
        mgr = models.User(
            username="clean_hint_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        prod = models.Product(name="Americano", price=3.50, stock=100)
        db.add_all([mgr, prod])
        db.commit()
        prod_id = prod.id
        sales_rollups.backfill_sales_reports(db)
        db.commit()
    finally:
        db.close()

    headers = _manager_headers("clean_hint_mgr")

    # Complete an initial drain so SQLite marks the engine clean
    assert sales_rollups.flush_sales_rollup_outbox(SessionLocal) == 0

    outbox_selects: list[str] = []

    @event.listens_for(engine, "before_cursor_execute")
    def _record_outbox_selects(
        _conn: Any,
        _cursor: Any,
        statement: str,
        _params: Any,
        _ctx: Any,
        _executemany: bool,
    ) -> None:
        lower = statement.lower()
        if "select" in lower and "sales_rollup_outbox" in lower:
            outbox_selects.append(statement)

    try:
        for path in (
            "/api/dashboard/summary",
            "/api/reports/daily",
            "/api/reports/weekly",
            "/api/reports/monthly",
        ):
            resp = client.get(path, headers=headers)
            assert resp.status_code == 200
        assert outbox_selects == [], (
            f"Expected zero outbox SELECTs on clean SQLite reads, got: {outbox_selects}"
        )

        # Order creation invalidates the clean hint -> read-your-writes sees $7.00
        create_resp = client.post(
            "/orders/",
            json={
                "status": "pending",
                "items": [{"product_id": prod_id, "quantity": 2}],
            },
            headers=headers,
        )
        assert create_resp.status_code == 200
        dash1 = client.get("/api/dashboard/summary", headers=headers)
        assert dash1.status_code == 200
        assert dash1.json()["totalSales"] == 7.0

        # After that single-batch drain completed, reads are clean again
        outbox_selects.clear()
        assert client.get("/api/dashboard/summary", headers=headers).status_code == 200
        assert client.get("/api/reports/daily", headers=headers).status_code == 200
        assert outbox_selects == []

        # Price update invalidates the clean hint -> read-your-writes sees $9.00
        price_resp = client.put(
            f"/inventory/{prod_id}",
            json={"name": "Americano", "price": 4.50, "stock": 98},
            headers=headers,
        )
        assert price_resp.status_code == 200
        dash2 = client.get("/api/dashboard/summary", headers=headers)
        assert dash2.status_code == 200
        assert dash2.json()["totalSales"] == 9.0

        # Clean again after the price-change outbox event is drained
        outbox_selects.clear()
        assert client.get("/api/dashboard/summary", headers=headers).status_code == 200
        assert outbox_selects == []
    finally:
        event.remove(engine, "before_cursor_execute", _record_outbox_selects)


def test_thread_safe_notify_rollup_worker_wakes_loop_from_worker_thread(
    tmp_path, monkeypatch
):
    db_file = tmp_path / "thread_notify_rollups.db"
    monkeypatch.setattr(sales_rollups, "ROLLUP_WORKER_COALESCE_DELAY_SECONDS", 0.01)
    monkeypatch.setattr(sales_rollups, "ROLLUP_WORKER_POLL_INTERVAL_SECONDS", 60.0)

    with isolated_db_env(f"sqlite:///{db_file}") as (test_engine, TestSessionLocal):
        with bind_app_database(test_engine, TestSessionLocal):

            async def _exercise_thread_notify() -> None:
                await sales_rollups.start_rollup_worker(app)
                try:
                    db = TestSessionLocal()
                    try:
                        sales_rollups.enqueue_order_sales_delta(
                            db,
                            order_id=None,
                            created_at=datetime(2026, 10, 2, 10, 0, 0, tzinfo=UTC),
                            sales_delta=15.0,
                            order_count_delta=1,
                        )
                        db.commit()
                    finally:
                        db.close()

                    # Call notify_rollup_worker from a non-event-loop worker thread
                    worker_thread = threading.Thread(
                        target=sales_rollups.notify_rollup_worker
                    )
                    worker_thread.start()
                    worker_thread.join(timeout=5.0)
                    assert not worker_thread.is_alive()

                    deadline = time.monotonic() + 5.0
                    drained = False
                    while time.monotonic() < deadline:
                        check_db = TestSessionLocal()
                        try:
                            if not sales_rollups.has_pending_outbox_events(check_db):
                                drained = True
                                break
                        finally:
                            check_db.close()
                        await asyncio.sleep(0.02)

                    assert drained, (
                        "Worker thread notify_rollup_worker() did not wake worker"
                    )
                finally:
                    await sales_rollups.stop_rollup_worker()

            asyncio.run(_exercise_thread_notify())


def test_postgresql_read_catchup_checks_outbox_and_wakes_worker_when_lock_busy(
    rollup_env, monkeypatch
):
    engine, SessionLocal, _ = rollup_env
    db = SessionLocal()
    try:
        sales_rollups.enqueue_order_sales_delta(
            db,
            order_id=None,
            created_at=datetime(2026, 10, 3, 10, 0, 0, tzinfo=UTC),
            sales_delta=10.0,
            order_count_delta=1,
        )
        db.commit()

        # Simulate PostgreSQL dialect with busy advisory lock
        monkeypatch.setattr(engine.dialect, "name", "postgresql")
        has_pending_calls = 0
        orig_has_pending = sales_rollups.has_pending_outbox_events

        def _spy_has_pending(session: Session) -> bool:
            nonlocal has_pending_calls
            has_pending_calls += 1
            return orig_has_pending(session)

        notify_calls = 0

        def _spy_notify() -> None:
            nonlocal notify_calls
            notify_calls += 1

        monkeypatch.setattr(
            sales_rollups, "has_pending_outbox_events", _spy_has_pending
        )
        monkeypatch.setattr(
            sales_rollups,
            "_process_outbox_batch_with_status",
            lambda _db, **_kw: (0, False),
        )
        monkeypatch.setattr(sales_rollups, "notify_rollup_worker", _spy_notify)

        processed = sales_rollups.catch_up_sales_rollup_outbox_for_read(db)
        assert processed == 0
        assert has_pending_calls == 1
        assert notify_calls == 1
    finally:
        db.close()
