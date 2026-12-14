import asyncio
import os
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, func, inspect, select, text
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import QueuePool

os.environ.setdefault("JWT_SECRET", "test-secret-key-for-sales-rollups-12345")

from app import auth, database, models, sales_rollups, schemas  # noqa: E402
from app.database import Base, get_db  # noqa: E402
from app.main import app, ensure_indexes  # noqa: E402
from app.websockets import flush_broadcast_queue, sio  # noqa: E402
from tests.harness import build_test_engine, reset_test_database  # noqa: E402


@pytest.fixture
def rollup_env(tmp_path):
    db_file = tmp_path / "sales_rollups.db"
    engine = build_test_engine(f"sqlite:///{db_file}")
    reset_test_database(engine)
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    def override_get_db():
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    previous_overrides = dict(app.dependency_overrides)
    app.dependency_overrides[get_db] = override_get_db
    client = TestClient(app)
    try:
        yield engine, TestingSessionLocal, client
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(previous_overrides)
        engine.dispose()


def _manager_headers(username: str = "rollup_mgr") -> dict[str, str]:
    token = auth.create_access_token({"sub": username, "is_manager": True})
    return {"Authorization": f"Bearer {token}"}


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
    engine = create_engine(
        f"sqlite:///{legacy_db}",
        connect_args={"check_same_thread": False},
    )
    try:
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

        SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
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
    finally:
        engine.dispose()


def test_explain_query_plan_uses_sales_reports_index_without_scanning_orders(tmp_path):
    db_file = tmp_path / "explain_rollups.db"
    engine = create_engine(
        f"sqlite:///{db_file}",
        connect_args={"check_same_thread": False},
    )
    try:
        with engine.begin() as conn:
            Base.metadata.create_all(bind=conn)
            ensure_indexes(bind_engine=conn)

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

        # Confirm upsert SQL compiles cleanly for PostgreSQL
        pg_upsert = str(
            sales_rollups._UPSERT_ROLLUP_SQL.compile(dialect=postgresql.dialect())
        )
        assert "ON CONFLICT (report_type, created_at) DO UPDATE" in pg_upsert
    finally:
        engine.dispose()


def test_concurrent_order_writes_and_cancellations_keep_rollups_exact(
    tmp_path, monkeypatch
):
    db_file = tmp_path / "concurrent_rollups.db"
    test_engine = build_test_engine(
        f"sqlite:///{db_file}",
        sqlite_connect_args={"timeout": 30.0},
        poolclass=QueuePool,
        pool_size=5,
        max_overflow=10,
        pool_timeout=5.0,
    )
    if test_engine.dialect.name == "sqlite":

        @event.listens_for(test_engine, "connect")
        def _set_wal(dbapi_conn: Any, _record: Any) -> None:
            cursor = dbapi_conn.cursor()
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA synchronous=NORMAL")
            cursor.execute("PRAGMA busy_timeout=30000")
            cursor.close()

    TestSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=test_engine)
    monkeypatch.setattr(database, "engine", test_engine)
    monkeypatch.setattr(database, "SessionLocal", TestSessionLocal)

    async def _noop_emit(*_args: Any, **_kwargs: Any) -> None:
        return None

    monkeypatch.setattr(sio, "emit", _noop_emit)
    reset_test_database(test_engine)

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
                                {"product_id": p1_id, "quantity": (idx % 3) + 1},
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
            mixed_resps = await asyncio.gather(*cancel_tasks, *more_create_tasks)
            assert all(r.status_code == 200 for r in mixed_resps)
            await flush_broadcast_queue()

            # 3. Verify dashboard and all report buckets match live SQL totals exactly
            dash = await client.get("/dashboard/summary", headers=headers)
            assert dash.status_code == 200

            check_db = TestSessionLocal()
            try:
                expected_total, expected_by_type = _live_totals(check_db)
            finally:
                check_db.close()

            assert dash.json()["totalSales"] == expected_total
            for rtype in sales_rollups.PERIOD_REPORT_TYPES:
                rep = await client.get(f"/reports/{rtype}?limit=100", headers=headers)
                assert rep.status_code == 200
                actual = [(r["created_at"], r["total_sales"]) for r in rep.json()]
                assert actual == expected_by_type[rtype]

    try:
        asyncio.run(_exercise_concurrency())
    finally:
        test_engine.dispose()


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


def _capture_sql_statements(engine: Any) -> tuple[list[str], Any]:
    statements: list[str] = []

    def _listener(
        _conn: Any,
        _cursor: Any,
        statement: str,
        _parameters: Any,
        _context: Any,
        _executemany: bool,
    ) -> None:
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _listener)
    return statements, _listener


def test_warm_boot_ensure_sales_rollups_skips_order_scans(tmp_path):
    db_file = tmp_path / "warm_boot_rollups.db"
    engine = build_test_engine(f"sqlite:///{db_file}")
    try:
        reset_test_database(engine)
        SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
        db = SessionLocal()
        try:
            prod = models.Product(name="Cold Brew", price=4.50, stock=100)
            db.add(prod)
            db.flush()
            order = models.Order(
                status="completed",
                created_at=datetime(2026, 10, 5, 14, 0, 0, tzinfo=UTC),
            )
            db.add(order)
            db.flush()
            db.add(models.OrderItem(order_id=order.id, product_id=prod.id, quantity=2))
            db.commit()
            assert sales_rollups.backfill_sales_reports(db) is True
            db.commit()
        finally:
            db.close()

        statements, listener = _capture_sql_statements(engine)
        try:
            sales_rollups.ensure_sales_rollups(engine)
        finally:
            event.remove(engine, "before_cursor_execute", listener)

        order_table_queries = [
            stmt
            for stmt in statements
            if any(tbl in stmt.lower() for tbl in ("orders", "order_items", "products"))
        ]
        assert order_table_queries == [], (
            f"Warm-boot ensure_sales_rollups unexpectedly scanned order tables: "
            f"{order_table_queries}"
        )

        # Direct backfill_sales_reports(db) must also short-circuit in O(1)
        db = SessionLocal()
        try:
            statements, listener = _capture_sql_statements(engine)
            try:
                assert sales_rollups.backfill_sales_reports(db) is False
            finally:
                event.remove(engine, "before_cursor_execute", listener)

            order_table_queries = [
                stmt
                for stmt in statements
                if any(
                    tbl in stmt.lower() for tbl in ("orders", "order_items", "products")
                )
            ]
            assert order_table_queries == []
        finally:
            db.close()
    finally:
        engine.dispose()


def test_cold_boot_empty_db_runs_only_lightweight_checks(tmp_path):
    db_file = tmp_path / "empty_cold_boot.db"
    engine = build_test_engine(f"sqlite:///{db_file}")
    try:
        reset_test_database(engine)

        statements, listener = _capture_sql_statements(engine)
        try:
            sales_rollups.ensure_sales_rollups(engine)
        finally:
            event.remove(engine, "before_cursor_execute", listener)

        order_queries = [
            stmt
            for stmt in statements
            if any(tbl in stmt.lower() for tbl in ("orders", "order_items", "products"))
        ]
        assert len(order_queries) == 1, (
            f"Expected only the LIMIT 1 has_active_orders check, got: {order_queries}"
        )
        assert "limit" in order_queries[0].lower()
        assert "group by" not in order_queries[0].lower()
        assert "products" not in order_queries[0].lower()
    finally:
        engine.dispose()


def test_single_pass_backfill_and_verify_reconciliation(rollup_env):
    engine, SessionLocal, client = rollup_env
    db = SessionLocal()
    try:
        mgr = models.User(
            username="rollup_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        p1 = models.Product(name="Flat White", price=4.25, stock=100)
        p2 = models.Product(name="Croissant", price=3.75, stock=100)
        db.add_all([mgr, p1, p2])
        db.flush()

        # Span multiple days, ISO weeks, and months (including Sunday/Monday
        # week boundary and cancelled orders).
        seed_orders = [
            (datetime(2026, 8, 30, 11, 0, tzinfo=UTC), "completed", [(p1.id, 2)]),
            (
                datetime(2026, 8, 31, 9, 30, tzinfo=UTC),
                "completed",
                [(p1.id, 1), (p2.id, 2)],
            ),
            (datetime(2026, 9, 1, 15, 0, tzinfo=UTC), "pending", [(p2.id, 3)]),
            (datetime(2026, 9, 1, 18, 0, tzinfo=UTC), "cancelled", [(p1.id, 10)]),
            (datetime(2026, 9, 7, 10, 0, tzinfo=UTC), "in_progress", [(p1.id, 4)]),
        ]
        for created_at, status, items in seed_orders:
            o = models.Order(status=status, created_at=created_at)
            db.add(o)
            db.flush()
            for pid, qty in items:
                db.add(models.OrderItem(order_id=o.id, product_id=pid, quantity=qty))
        db.commit()

        # Forced backfill must execute exactly 1 three-table join query
        statements, listener = _capture_sql_statements(engine)
        try:
            assert sales_rollups.backfill_sales_reports(db, force=True) is True
            db.commit()
        finally:
            event.remove(engine, "before_cursor_execute", listener)

        three_table_joins = [
            stmt
            for stmt in statements
            if "orders" in stmt.lower()
            and "order_items" in stmt.lower()
            and "products" in stmt.lower()
        ]
        assert len(three_table_joins) == 1, (
            f"Expected 1 three-table join scan during forced backfill, "
            f"got {len(three_table_joins)}: {three_table_joins}"
        )

        # Verify exact lifetime count and bucket totals
        lifetime = db.scalars(
            select(models.SalesReport).where(
                models.SalesReport.report_type == sales_rollups.LIFETIME_REPORT_TYPE,
                models.SalesReport.created_at == sales_rollups.LIFETIME_BUCKET_START,
            )
        ).one()
        assert lifetime.active_order_count == 4

        # verify=True returns False when rollups are already exact (1 scan)
        statements, listener = _capture_sql_statements(engine)
        try:
            assert sales_rollups.backfill_sales_reports(db, verify=True) is False
        finally:
            event.remove(engine, "before_cursor_execute", listener)

        verify_joins = [
            stmt
            for stmt in statements
            if "orders" in stmt.lower()
            and "order_items" in stmt.lower()
            and "products" in stmt.lower()
        ]
        assert len(verify_joins) == 1

        # Introduce drift and verify that verify=True repairs it in 1 scan
        lifetime.total_sales = 0.0
        db.commit()

        statements, listener = _capture_sql_statements(engine)
        try:
            assert sales_rollups.backfill_sales_reports(db, verify=True) is True
            db.commit()
        finally:
            event.remove(engine, "before_cursor_execute", listener)

        repair_joins = [
            stmt
            for stmt in statements
            if "orders" in stmt.lower()
            and "order_items" in stmt.lower()
            and "products" in stmt.lower()
        ]
        assert len(repair_joins) == 1
    finally:
        db.close()

    headers = _manager_headers()
    _assert_endpoints_match_live(client, SessionLocal, headers)
