import os
import re
import socket
import subprocess
import sys
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, delete, event, func, select, text, update
from sqlalchemy.dialects import postgresql
from sqlalchemy.engine import make_url
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import QueuePool, StaticPool

# Ensure backend root is importable and DATABASE_URL is set before app imports
BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from tests.harness import (  # noqa: E402
    get_configured_database_url,
    isolated_db_env,
    override_app_db,
)

if get_configured_database_url() is None:
    os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")

from app import auth, database, models  # noqa: E402
from app.database import Base  # noqa: E402
from app.routers import orders as orders_router  # noqa: E402

SELECT_RE = re.compile(r"^\s*SELECT\b", re.IGNORECASE | re.DOTALL)
UPDATE_RE = re.compile(r"^\s*UPDATE\b", re.IGNORECASE | re.DOTALL)
INSERT_RE = re.compile(r"^\s*INSERT\b", re.IGNORECASE | re.DOTALL)
SELECT_ORDERS_RE = re.compile(
    r"^\s*SELECT\b[^()]*\bFROM\s+(?:[\w\"`]+\.)?orders\b", re.IGNORECASE | re.DOTALL
)
SELECT_ORDER_ITEMS_RE = re.compile(
    r"^\s*SELECT\b.*\bFROM\s+(?:[\w\"`]+\.)?order_items\b", re.IGNORECASE | re.DOTALL
)
SELECT_PRODUCTS_RE = re.compile(
    r"^\s*SELECT\b.*\bFROM\s+(?:[\w\"`]+\.)?products\b", re.IGNORECASE | re.DOTALL
)
UPDATE_PRODUCTS_RE = re.compile(
    r"^\s*UPDATE\s+(?:[\w\"`]+\.)?products\b", re.IGNORECASE | re.DOTALL
)
UPDATE_ORDERS_RE = re.compile(
    r"^\s*UPDATE\s+(?:[\w\"`]+\.)?orders\b", re.IGNORECASE | re.DOTALL
)
INSERT_ORDERS_RE = re.compile(
    r"^\s*INSERT\s+INTO\s+(?:[\w\"`]+\.)?orders\b", re.IGNORECASE | re.DOTALL
)
INSERT_ORDER_ITEMS_RE = re.compile(
    r"^\s*INSERT\s+INTO\s+(?:[\w\"`]+\.)?order_items\b", re.IGNORECASE | re.DOTALL
)


class QueryTracker:
    def __init__(self) -> None:
        self.statements: list[str] = []
        self.executemany_flags: list[bool] = []
        self.pg_statements: list[str] = []
        self.commits: int = 0

    def reset(self) -> None:
        self.statements.clear()
        self.executemany_flags.clear()
        self.pg_statements.clear()
        self.commits = 0

    @property
    def selects(self) -> list[str]:
        return [stmt for stmt in self.statements if SELECT_RE.match(stmt)]

    @property
    def updates(self) -> list[str]:
        return [stmt for stmt in self.statements if UPDATE_RE.match(stmt)]

    @property
    def inserts(self) -> list[str]:
        return [stmt for stmt in self.statements if INSERT_RE.match(stmt)]

    @property
    def order_selects(self) -> list[str]:
        return [stmt for stmt in self.statements if SELECT_ORDERS_RE.match(stmt)]

    @property
    def order_item_selects(self) -> list[str]:
        return [stmt for stmt in self.statements if SELECT_ORDER_ITEMS_RE.match(stmt)]

    @property
    def product_selects(self) -> list[str]:
        return [stmt for stmt in self.statements if SELECT_PRODUCTS_RE.match(stmt)]

    @property
    def product_updates(self) -> list[str]:
        return [stmt for stmt in self.statements if UPDATE_PRODUCTS_RE.match(stmt)]

    @property
    def order_updates(self) -> list[str]:
        return [stmt for stmt in self.statements if UPDATE_ORDERS_RE.match(stmt)]

    @property
    def order_inserts(self) -> list[str]:
        return [stmt for stmt in self.statements if INSERT_ORDERS_RE.match(stmt)]

    @property
    def order_item_inserts(self) -> list[str]:
        return [stmt for stmt in self.statements if INSERT_ORDER_ITEMS_RE.match(stmt)]

    @property
    def pg_product_selects(self) -> list[str]:
        return [stmt for stmt in self.pg_statements if SELECT_PRODUCTS_RE.match(stmt)]

    @property
    def pg_product_updates(self) -> list[str]:
        return [stmt for stmt in self.pg_statements if UPDATE_PRODUCTS_RE.match(stmt)]

    @property
    def pg_order_updates(self) -> list[str]:
        return [stmt for stmt in self.pg_statements if UPDATE_ORDERS_RE.match(stmt)]

    @property
    def pg_order_item_inserts(self) -> list[str]:
        return [
            stmt for stmt in self.pg_statements if INSERT_ORDER_ITEMS_RE.match(stmt)
        ]


@pytest.fixture()
def test_env(monkeypatch):
    with isolated_db_env(
        "sqlite://",
        poolclass=StaticPool,
        drop_on_exit=True,
        expire_on_commit=True,
    ) as (engine, TestingSessionLocal):
        tracker = QueryTracker()

        @event.listens_for(engine, "before_cursor_execute")
        def _on_execute(conn, cursor, statement, parameters, context, executemany):
            tracker.statements.append(statement)
            tracker.executemany_flags.append(bool(executemany))

        @event.listens_for(TestingSessionLocal, "do_orm_execute")
        def _on_orm_execute(orm_execute_state):
            if (
                orm_execute_state.is_select
                or orm_execute_state.is_insert
                or orm_execute_state.is_update
            ):
                compiled = str(
                    orm_execute_state.statement.compile(dialect=postgresql.dialect())
                )
                tracker.pg_statements.append(compiled)

        @event.listens_for(TestingSessionLocal, "after_commit")
        def _on_commit(session):
            tracker.commits += 1

        # Seed user and 15 distinct products
        seed_db = TestingSessionLocal()
        try:
            user = models.User(
                username="barista", hashed_password="hashed", is_manager=False
            )
            products = [
                models.Product(name=f"Coffee #{i}", price=3.50 + i * 0.25, stock=20)
                for i in range(1, 16)
            ]
            seed_db.add(user)
            seed_db.add_all(products)
            seed_db.commit()
            user_id = user.id
            product_ids = [p.id for p in products]
        finally:
            seed_db.close()

        emit_events: list[tuple[str, tuple[Any, ...], dict[str, int]]] = []

        async def _fake_emit(event_name: str, *args, **kwargs):
            # Verify emit occurs only after transaction changes are committed
            check_db = TestingSessionLocal()
            try:
                emit_events.append(
                    (
                        event_name,
                        args,
                        {
                            "commits_so_far": tracker.commits,
                            "order_count": check_db.execute(
                                select(func.count()).select_from(models.Order)
                            ).scalar_one(),
                        },
                    )
                )
            finally:
                check_db.close()

        emit_mock = AsyncMock(side_effect=_fake_emit)
        monkeypatch.setattr(orders_router.sio, "emit", emit_mock)

        app = FastAPI()
        app.include_router(orders_router.router, prefix="/orders")

        def _override_current_user():
            return models.User(id=user_id, username="barista", is_manager=False)

        app.dependency_overrides[auth.get_current_user] = _override_current_user

        with override_app_db(app, TestingSessionLocal):
            client = TestClient(app)
            tracker.reset()

            yield {
                "app": app,
                "client": client,
                "SessionLocal": TestingSessionLocal,
                "tracker": tracker,
                "product_ids": product_ids,
                "emit_mock": emit_mock,
                "emit_events": emit_events,
            }


def _resolve_reachable_postgres_url() -> str | None:
    configured_url = get_configured_database_url()
    candidate = (
        os.getenv("TEST_POSTGRES_URL")
        or (
            configured_url
            if configured_url
            and configured_url.startswith(("postgres://", "postgresql"))
            else None
        )
        or "postgresql://postgres:postgres@127.0.0.1:5432/coffee_test"
    )
    normalized = database._normalize_database_url(candidate)
    if not normalized.startswith("postgresql+psycopg2://"):
        return None
    parsed = make_url(normalized)
    host = parsed.host or "127.0.0.1"
    port = parsed.port or 5432
    try:
        with socket.create_connection((host, port), timeout=0.25):
            pass
    except OSError:
        if "TEST_POSTGRES_URL" not in os.environ and configured_url is None:
            return None
    probe_engine = create_engine(
        normalized,
        connect_args={"connect_timeout": 2},
    )
    try:
        with probe_engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        return normalized
    except Exception:
        return None
    finally:
        probe_engine.dispose()


@pytest.fixture()
def pg_test_env(monkeypatch):
    pg_url = _resolve_reachable_postgres_url()
    if pg_url is None:
        pytest.skip("PostgreSQL instance not reachable for live psycopg2 query tests")
    assert pg_url is not None

    schema_name = f"test_order_mutations_{uuid.uuid4().hex[:12]}"
    admin_engine = create_engine(pg_url)
    with admin_engine.begin() as conn:
        conn.execute(text(f'CREATE SCHEMA "{schema_name}"'))

    engine_kwargs = database._build_engine_kwargs(pg_url)
    engine_kwargs["connect_args"] = {
        **engine_kwargs.get("connect_args", {}),
        "options": f"-c search_path={schema_name}",
    }
    engine = create_engine(pg_url, **engine_kwargs)
    PgSessionLocal = sessionmaker(
        autocommit=False,
        autoflush=False,
        expire_on_commit=True,
        bind=engine,
    )
    Base.metadata.create_all(bind=engine)

    tracker = QueryTracker()

    @event.listens_for(engine, "before_cursor_execute")
    def _on_pg_execute(conn, cursor, statement, parameters, context, executemany):
        tracker.statements.append(statement)
        tracker.executemany_flags.append(bool(executemany))

    @event.listens_for(PgSessionLocal, "after_commit")
    def _on_pg_commit(session):
        tracker.commits += 1

    seed_db = PgSessionLocal()
    try:
        user = models.User(
            username="barista",
            hashed_password="hashed",
            is_manager=False,
        )
        other_user = models.User(
            username="other_barista",
            hashed_password="hashed",
            is_manager=False,
        )
        products = [
            models.Product(name=f"PG Coffee #{i}", price=3.50 + i * 0.25, stock=50)
            for i in range(1, 26)
        ]
        seed_db.add_all([user, other_user, *products])
        seed_db.commit()
        user_id = user.id
        other_user_id = other_user.id
        product_ids = [p.id for p in products]
    finally:
        seed_db.close()

    emit_events: list[tuple[str, tuple[Any, ...]]] = []

    async def _fake_pg_emit(event_name: str, *args, **kwargs):
        emit_events.append((event_name, args))

    emit_mock = AsyncMock(side_effect=_fake_pg_emit)
    monkeypatch.setattr(orders_router.sio, "emit", emit_mock)

    app = FastAPI()
    app.include_router(orders_router.router, prefix="/orders")

    def _override_current_user():
        return models.User(id=user_id, username="barista", is_manager=False)

    app.dependency_overrides[auth.get_current_user] = _override_current_user

    try:
        with override_app_db(app, PgSessionLocal):
            client = TestClient(app)
            tracker.reset()

            yield {
                "app": app,
                "engine": engine,
                "client": client,
                "SessionLocal": PgSessionLocal,
                "tracker": tracker,
                "user_id": user_id,
                "other_user_id": other_user_id,
                "product_ids": product_ids,
                "emit_events": emit_events,
            }
    finally:
        engine.dispose()
        with admin_engine.begin() as conn:
            conn.execute(text(f'DROP SCHEMA IF EXISTS "{schema_name}" CASCADE'))
        admin_engine.dispose()


def test_multi_item_create_and_cancel_batch_product_queries_and_single_commit(test_env):
    client: TestClient = test_env["client"]
    tracker: QueryTracker = test_env["tracker"]
    product_ids: list[int] = test_env["product_ids"]
    emit_events = test_env["emit_events"]
    SessionLocal = test_env["SessionLocal"]

    # Checkout a 15-item order
    tracker.reset()
    emit_events.clear()
    payload = {
        "status": "pending",
        "items": [{"product_id": pid, "quantity": 2} for pid in product_ids],
    }
    resp = client.post("/orders/", json=payload)
    assert resp.status_code == 200, resp.text

    data = resp.json()
    assert data["status"] == "pending"
    assert data["user_id"] == 1
    assert len(data["items"]) == 15
    assert [it["product"]["stock"] for it in data["items"]] == [18] * 15
    assert len(tracker.product_selects) == 1
    assert len(tracker.product_updates) == 1
    assert len(tracker.order_inserts) == 1
    assert len(tracker.order_item_inserts) == 1
    assert len(tracker.updates) == 1
    assert len(tracker.inserts) == 3  # orders + order_items + 1 batched rollup upsert
    assert "FOR UPDATE" in tracker.pg_product_selects[0]
    assert len(tracker.pg_product_updates) == 1
    assert "CASE" in tracker.pg_product_updates[0].upper()
    assert len(tracker.pg_order_item_inserts) == 1
    assert "RETURNING" in tracker.pg_order_item_inserts[0].upper()
    assert tracker.commits == 1
    assert [ev[0] for ev in emit_events] == ["new_order", "stock_update"]
    assert all(
        ev[2]["commits_so_far"] == 1 and ev[2]["order_count"] == 1 for ev in emit_events
    )

    # Cancel the 15-item order
    order_id = data["id"]
    tracker.reset()
    emit_events.clear()
    cancel_resp = client.post(f"/orders/{order_id}/cancel")
    assert cancel_resp.status_code == 200, cancel_resp.text

    cancelled = cancel_resp.json()
    assert cancelled["id"] == order_id
    assert cancelled["status"] == "cancelled"
    assert len(cancelled["items"]) == 15
    assert [it["product"]["stock"] for it in cancelled["items"]] == [20] * 15
    assert len(tracker.order_selects) == 1
    assert len(tracker.order_item_selects) == 1
    assert len(tracker.product_selects) == 1
    assert len(tracker.order_updates) == 1
    assert len(tracker.product_updates) == 1
    assert len(tracker.updates) == 2
    assert len(tracker.inserts) == 1  # 1 batched rollup upsert
    assert "FOR UPDATE" in tracker.pg_product_selects[0]
    assert len(tracker.pg_order_updates) == 1
    assert len(tracker.pg_product_updates) == 1
    assert "CASE" in tracker.pg_product_updates[0].upper()
    assert tracker.commits == 1
    assert [ev[0] for ev in emit_events] == ["stock_update", "order_cancelled"]
    assert emit_events[1][1] == (
        {
            "id": order_id,
            "status": "cancelled",
            "created_at": cancelled["created_at"],
            "total_price": cancelled["total_price"],
            "order_id": order_id,
        },
    )
    assert all(ev[2]["commits_so_far"] == 1 for ev in emit_events)

    db = SessionLocal()
    try:
        stocks = [
            p.stock
            for p in db.scalars(
                select(models.Product).order_by(models.Product.id)
            ).all()
        ]
        assert stocks == [20] * 15
    finally:
        db.close()


def _ensure_product_count(
    session_factory, existing_ids: list[int], count: int
) -> list[int]:
    if len(existing_ids) >= count:
        return existing_ids[:count]
    all_ids = list(existing_ids)
    db = session_factory()
    try:
        extra = [
            models.Product(name=f"Coffee #{i}", price=3.50 + i * 0.25, stock=20)
            for i in range(len(existing_ids) + 1, count + 1)
        ]
        db.add_all(extra)
        db.commit()
        all_ids.extend(p.id for p in extra)
    finally:
        db.close()
    return all_ids[:count]


@pytest.mark.parametrize("item_count", [1, 5, 10, 15, 25])
def test_constant_product_select_count_across_cart_sizes(test_env, item_count):
    client: TestClient = test_env["client"]
    tracker: QueryTracker = test_env["tracker"]
    product_ids = _ensure_product_count(
        test_env["SessionLocal"], test_env["product_ids"], item_count
    )

    tracker.reset()
    create_resp = client.post(
        "/orders/",
        json={"items": [{"product_id": pid, "quantity": 1} for pid in product_ids]},
    )
    assert create_resp.status_code == 200
    created = create_resp.json()
    assert len(created["items"]) == item_count
    assert len(tracker.product_selects) == 1
    assert len(tracker.product_updates) == 1
    assert len(tracker.order_inserts) == 1
    assert len(tracker.order_item_inserts) == 1
    assert len(tracker.updates) == 1
    assert len(tracker.inserts) == 3  # orders + order_items + 1 batched rollup upsert
    assert len(tracker.pg_product_selects) == 1
    assert len(tracker.pg_product_updates) == 1
    assert len(tracker.pg_order_item_inserts) == 1
    assert not any(tracker.executemany_flags)
    assert tracker.commits == 1

    order_id = created["id"]
    tracker.reset()
    cancel_resp = client.post(f"/orders/{order_id}/cancel")
    assert cancel_resp.status_code == 200
    cancelled = cancel_resp.json()
    assert len(cancelled["items"]) == item_count
    assert len(tracker.order_selects) == 1
    assert len(tracker.order_item_selects) == 1
    assert len(tracker.product_selects) == 1
    assert len(tracker.order_updates) == 1
    assert len(tracker.product_updates) == 1
    assert len(tracker.updates) == 2
    assert len(tracker.inserts) == 1  # 1 batched rollup upsert
    assert len(tracker.pg_product_selects) == 1
    assert len(tracker.pg_order_updates) == 1
    assert len(tracker.pg_product_updates) == 1
    assert not any(tracker.executemany_flags)
    assert tracker.commits == 1


@pytest.mark.parametrize("item_count", [1, 10, 25])
def test_constant_write_and_select_counts_across_cart_sizes_on_postgresql(
    pg_test_env, item_count
):
    client: TestClient = pg_test_env["client"]
    tracker: QueryTracker = pg_test_env["tracker"]
    engine = pg_test_env["engine"]
    product_ids: list[int] = pg_test_env["product_ids"][:item_count]

    assert engine.dialect.name == "postgresql"
    assert engine.dialect.driver == "psycopg2"
    assert engine.dialect.executemany_mode.name == "EXECUTEMANY_VALUES_PLUS_BATCH"

    tracker.reset()
    create_resp = client.post(
        "/orders/",
        json={"items": [{"product_id": pid, "quantity": 2} for pid in product_ids]},
    )
    assert create_resp.status_code == 200, create_resp.text
    created = create_resp.json()
    assert len(created["items"]) == item_count
    assert [it["product"]["stock"] for it in created["items"]] == [48] * item_count
    assert len(tracker.statements) == 5
    assert len(tracker.product_selects) == 1
    assert "FOR UPDATE" in tracker.product_selects[0].upper()
    assert len(tracker.product_updates) == 1
    assert "CASE" in tracker.product_updates[0].upper()
    assert len(tracker.order_inserts) == 1
    assert len(tracker.order_item_inserts) == 1
    assert "RETURNING" in tracker.order_item_inserts[0].upper()
    assert not any(tracker.executemany_flags)
    assert tracker.commits == 1

    order_id = created["id"]
    tracker.reset()
    cancel_resp = client.post(f"/orders/{order_id}/cancel")
    assert cancel_resp.status_code == 200, cancel_resp.text
    cancelled = cancel_resp.json()
    assert cancelled["status"] == "cancelled"
    assert len(cancelled["items"]) == item_count
    assert [it["product"]["stock"] for it in cancelled["items"]] == [50] * item_count
    assert len(tracker.statements) == 6
    assert len(tracker.order_selects) == 1
    assert len(tracker.order_item_selects) == 1
    assert len(tracker.product_selects) == 1
    assert "FOR UPDATE" in tracker.product_selects[0].upper()
    assert len(tracker.order_updates) == 1
    assert len(tracker.product_updates) == 1
    assert "CASE" in tracker.product_updates[0].upper()
    assert not any(tracker.executemany_flags)
    assert tracker.commits == 1


def test_http_400_failures_leave_zero_orphan_orders_and_unchanged_stock(test_env):
    client: TestClient = test_env["client"]
    tracker: QueryTracker = test_env["tracker"]
    product_ids: list[int] = test_env["product_ids"]
    emit_events = test_env["emit_events"]
    SessionLocal = test_env["SessionLocal"]

    # 1. Missing product ID
    tracker.reset()
    emit_events.clear()
    r_missing = client.post(
        "/orders/",
        json={
            "items": [
                {"product_id": product_ids[0], "quantity": 1},
                {"product_id": 99999, "quantity": 1},
            ]
        },
    )
    assert r_missing.status_code == 400
    assert r_missing.json()["detail"] == "Product 99999 does not exist"
    assert tracker.commits == 0
    assert emit_events == []

    # 2. Non-positive quantity rejected by Pydantic schema bounds (Field(ge=1))
    tracker.reset()
    r_zero = client.post(
        "/orders/",
        json={
            "items": [
                {"product_id": product_ids[0], "quantity": 2},
                {"product_id": product_ids[1], "quantity": 0},
            ]
        },
    )
    assert r_zero.status_code == 422
    assert any("quantity" in err.get("loc", []) for err in r_zero.json()["detail"])
    assert tracker.commits == 0
    assert emit_events == []

    # 3. Insufficient stock on multi-item order
    tracker.reset()
    r_insufficient = client.post(
        "/orders/",
        json={
            "items": [
                {"product_id": product_ids[0], "quantity": 5},
                {"product_id": product_ids[1], "quantity": 25},
            ]
        },
    )
    assert r_insufficient.status_code == 400
    assert (
        r_insufficient.json()["detail"]
        == "Insufficient stock for Coffee #2. Available: 20, requested: 25"
    )
    assert tracker.commits == 0
    assert emit_events == []

    db = SessionLocal()
    try:
        assert (
            db.execute(select(func.count()).select_from(models.Order)).scalar_one() == 0
        )
        assert (
            db.execute(select(func.count()).select_from(models.OrderItem)).scalar_one()
            == 0
        )
        stocks = [
            p.stock
            for p in db.scalars(
                select(models.Product).order_by(models.Product.id)
            ).all()
        ]
        assert stocks == [20] * 15
    finally:
        db.close()


def test_duplicate_product_ids_aggregate_for_validation_deduction_and_restock(test_env):
    client: TestClient = test_env["client"]
    tracker: QueryTracker = test_env["tracker"]
    pid = test_env["product_ids"][0]
    SessionLocal = test_env["SessionLocal"]

    # Split items (12 + 10 = 22 > 20 stock) must be rejected before persistence
    tracker.reset()
    bad_resp = client.post(
        "/orders/",
        json={
            "items": [
                {"product_id": pid, "quantity": 12},
                {"product_id": pid, "quantity": 10},
            ]
        },
    )
    assert bad_resp.status_code == 400
    assert (
        bad_resp.json()["detail"]
        == "Insufficient stock for Coffee #1. Available: 20, requested: 22"
    )
    assert len(tracker.product_selects) == 1
    assert tracker.commits == 0

    db = SessionLocal()
    try:
        assert (
            db.execute(select(func.count()).select_from(models.Order)).scalar_one() == 0
        )
        assert (
            db.scalars(select(models.Product).where(models.Product.id == pid))
            .one()
            .stock
            == 20
        )
    finally:
        db.close()

    # Valid split items (7 + 8 = 15 <= 20 stock) deduct 15 and restock 15 on cancel
    tracker.reset()
    test_env["emit_events"].clear()
    ok_resp = client.post(
        "/orders/",
        json={
            "items": [
                {"product_id": pid, "quantity": 7},
                {"product_id": pid, "quantity": 8},
            ]
        },
    )
    assert ok_resp.status_code == 200
    order_data = ok_resp.json()
    assert len(order_data["items"]) == 2
    assert [it["product"]["stock"] for it in order_data["items"]] == [5, 5]
    assert len(tracker.product_selects) == 1
    assert tracker.commits == 1
    stock_delta_create = next(
        args[0] for ev, args, _ in test_env["emit_events"] if ev == "stock_update"
    )
    assert len(stock_delta_create["updated"]) == 1
    assert stock_delta_create["updated"][0]["id"] == pid
    assert stock_delta_create["updated"][0]["stock"] == 5
    assert stock_delta_create["deleted_ids"] == []

    tracker.reset()
    cancel_resp = client.post(f"/orders/{order_data['id']}/cancel")
    assert cancel_resp.status_code == 200
    cancelled_data = cancel_resp.json()
    assert [it["product"]["stock"] for it in cancelled_data["items"]] == [20, 20]
    assert len(tracker.product_selects) == 1
    assert tracker.commits == 1


def test_empty_items_and_idempotent_cancel_and_missing_product_restock(test_env):
    client: TestClient = test_env["client"]
    tracker: QueryTracker = test_env["tracker"]
    p1, p2 = test_env["product_ids"][:2]
    emit_events = test_env["emit_events"]
    SessionLocal = test_env["SessionLocal"]

    # Empty items order skips Product IN () query completely
    tracker.reset()
    empty_resp = client.post("/orders/", json={"items": []})
    assert empty_resp.status_code == 200
    empty_order = empty_resp.json()
    assert empty_order["items"] == []
    assert len(tracker.product_selects) == 0
    assert tracker.commits == 1

    # Cancelling an empty order also skips Product IN () query
    tracker.reset()
    empty_cancel = client.post(f"/orders/{empty_order['id']}/cancel")
    assert empty_cancel.status_code == 200
    assert empty_cancel.json()["status"] == "cancelled"
    assert len(tracker.product_selects) == 0
    assert tracker.commits == 1

    # Create 2-item order, cancel once, then verify second cancel does not restock twice
    create_resp = client.post(
        "/orders/",
        json={
            "items": [
                {"product_id": p1, "quantity": 3},
                {"product_id": p2, "quantity": 4},
            ]
        },
    )
    assert create_resp.status_code == 200
    oid = create_resp.json()["id"]

    first_cancel = client.post(f"/orders/{oid}/cancel")
    assert first_cancel.status_code == 200

    tracker.reset()
    emit_events.clear()
    second_cancel = client.post(f"/orders/{oid}/cancel")
    assert second_cancel.status_code == 200
    second_data = second_cancel.json()
    assert second_data["status"] == "cancelled"
    assert [it["product"]["stock"] for it in second_data["items"]] == [20, 20]
    assert len(tracker.product_selects) == 1
    assert "FOR UPDATE" not in tracker.pg_product_selects[0]
    assert tracker.commits == 0
    assert emit_events == []

    # Create 2-item order, delete one Product row, and verify cancel restocks the other
    create_resp2 = client.post(
        "/orders/",
        json={
            "items": [
                {"product_id": p1, "quantity": 5},
                {"product_id": p2, "quantity": 6},
            ]
        },
    )
    assert create_resp2.status_code == 200
    oid2 = create_resp2.json()["id"]

    db = SessionLocal()
    try:
        db.execute(delete(models.Product).where(models.Product.id == p2))
        db.commit()
    finally:
        db.close()

    tracker.reset()
    emit_events.clear()
    partial_cancel = client.post(f"/orders/{oid2}/cancel")
    assert partial_cancel.status_code == 200
    partial_data = partial_cancel.json()
    assert partial_data["status"] == "cancelled"
    assert len(tracker.product_selects) == 1
    assert tracker.commits == 1
    assert [ev[0] for ev in emit_events] == ["stock_update", "order_cancelled"]
    assert emit_events[0][1] == (
        {
            "updated": [
                {
                    "id": p1,
                    "name": "Coffee #1",
                    "price": 3.75,
                    "stock": 20,
                }
            ],
            "deleted_ids": [],
        },
    )

    db = SessionLocal()
    try:
        assert (
            db.scalars(select(models.Product).where(models.Product.id == p1))
            .one()
            .stock
            == 20
        )
    finally:
        db.close()

    # Non-existent order returns 404
    tracker.reset()
    not_found = client.post("/orders/999999/cancel")
    assert not_found.status_code == 404
    assert not_found.json()["detail"] == "Order not found"
    assert len(tracker.statements) == 1
    assert len(tracker.order_selects) == 1
    assert len(tracker.order_item_selects) == 0


def test_rejected_403_and_400_cancels_run_single_select_without_loading_items(test_env):
    app: FastAPI = test_env["app"]
    client: TestClient = test_env["client"]
    tracker: QueryTracker = test_env["tracker"]
    product_ids: list[int] = test_env["product_ids"][:10]
    emit_events = test_env["emit_events"]
    SessionLocal = test_env["SessionLocal"]

    create_resp = client.post(
        "/orders/",
        json={"items": [{"product_id": pid, "quantity": 1} for pid in product_ids]},
    )
    assert create_resp.status_code == 200
    order_id = create_resp.json()["id"]

    # 1. Unauthorized 403 cancel executes only 1 SELECT on orders (0 OrderItem queries)
    prev_user_override = app.dependency_overrides[auth.get_current_user]
    app.dependency_overrides[auth.get_current_user] = lambda: models.User(
        id=999, username="other_staff", is_manager=False
    )
    try:
        tracker.reset()
        emit_events.clear()
        forbidden_resp = client.post(f"/orders/{order_id}/cancel")
        assert forbidden_resp.status_code == 403
        assert forbidden_resp.json()["detail"] == "Not authorized to cancel this order"
        assert len(tracker.statements) == 1
        assert len(tracker.selects) == 1
        assert len(tracker.order_selects) == 1
        assert len(tracker.order_item_selects) == 0
        assert len(tracker.product_selects) == 0
        assert len(tracker.updates) == 0
        assert tracker.commits == 0
        assert emit_events == []
    finally:
        app.dependency_overrides[auth.get_current_user] = prev_user_override

    # 2. Rejected 400 cancel on completed & shipped orders executes only 1 SELECT
    for terminal_status in ("completed", "shipped"):
        db = SessionLocal()
        try:
            db.execute(
                update(models.Order)
                .where(models.Order.id == order_id)
                .values(status=terminal_status)
            )
            db.commit()
        finally:
            db.close()

        tracker.reset()
        emit_events.clear()
        bad_status_resp = client.post(f"/orders/{order_id}/cancel")
        assert bad_status_resp.status_code == 400
        assert (
            bad_status_resp.json()["detail"] == "Cannot cancel order in current status"
        )
        assert len(tracker.statements) == 1
        assert len(tracker.selects) == 1
        assert len(tracker.order_selects) == 1
        assert len(tracker.order_item_selects) == 0
        assert len(tracker.product_selects) == 0
        assert len(tracker.updates) == 0
        assert tracker.commits == 0
        assert emit_events == []


def test_rejected_403_and_400_cancels_run_single_select_on_postgresql(pg_test_env):
    app: FastAPI = pg_test_env["app"]
    client: TestClient = pg_test_env["client"]
    tracker: QueryTracker = pg_test_env["tracker"]
    product_ids: list[int] = pg_test_env["product_ids"][:10]
    other_user_id: int = pg_test_env["other_user_id"]
    emit_events = pg_test_env["emit_events"]
    SessionLocal = pg_test_env["SessionLocal"]

    create_resp = client.post(
        "/orders/",
        json={"items": [{"product_id": pid, "quantity": 1} for pid in product_ids]},
    )
    assert create_resp.status_code == 200
    order_id = create_resp.json()["id"]

    prev_user_override = app.dependency_overrides[auth.get_current_user]
    app.dependency_overrides[auth.get_current_user] = lambda: models.User(
        id=other_user_id, username="other_barista", is_manager=False
    )
    try:
        tracker.reset()
        emit_events.clear()
        forbidden_resp = client.post(f"/orders/{order_id}/cancel")
        assert forbidden_resp.status_code == 403
        assert len(tracker.statements) == 1
        assert len(tracker.order_selects) == 1
        assert len(tracker.order_item_selects) == 0
        assert tracker.commits == 0
        assert emit_events == []
    finally:
        app.dependency_overrides[auth.get_current_user] = prev_user_override

    db = SessionLocal()
    try:
        db.execute(
            update(models.Order)
            .where(models.Order.id == order_id)
            .values(status="completed")
        )
        db.commit()
    finally:
        db.close()

    tracker.reset()
    emit_events.clear()
    bad_status_resp = client.post(f"/orders/{order_id}/cancel")
    assert bad_status_resp.status_code == 400
    assert len(tracker.statements) == 1
    assert len(tracker.order_selects) == 1
    assert len(tracker.order_item_selects) == 0
    assert tracker.commits == 0
    assert emit_events == []


def test_database_engine_executemany_mode_setup():
    # 1. URL normalization and kwargs generation across dialects
    pg_short = database._normalize_database_url(
        "postgres://user:pass@localhost:5432/coffee"
    )
    assert pg_short == "postgresql+psycopg2://user:pass@localhost:5432/coffee"
    pg_kwargs = database._build_engine_kwargs(pg_short)
    assert pg_kwargs == {
        "pool_pre_ping": True,
        "connect_args": {},
        "pool_size": database.DEFAULT_DB_POOL_SIZE,
        "max_overflow": database.DEFAULT_DB_MAX_OVERFLOW,
        "pool_timeout": database.DEFAULT_DB_POOL_TIMEOUT,
        "pool_recycle": database.DEFAULT_DB_POOL_RECYCLE,
        "executemany_mode": "values_plus_batch",
    }
    pg_engine = create_engine(pg_short, **pg_kwargs)
    try:
        executemany_mode = getattr(pg_engine.dialect, "executemany_mode", None)
        assert executemany_mode is not None
        assert executemany_mode.name == "EXECUTEMANY_VALUES_PLUS_BATCH"
    finally:
        pg_engine.dispose()

    sqlite_kwargs = database._build_engine_kwargs("sqlite:///./dev.db")
    assert sqlite_kwargs == {
        "pool_pre_ping": True,
        "connect_args": {"check_same_thread": False},
    }
    assert "executemany_mode" not in sqlite_kwargs
    sq_engine = create_engine("sqlite:///:memory:", **sqlite_kwargs)
    sq_engine.dispose()

    non_psycopg2_kwargs = database._build_engine_kwargs(
        "postgresql+psycopg://user:pass@localhost:5432/coffee"
    )
    assert "executemany_mode" not in non_psycopg2_kwargs
    assert non_psycopg2_kwargs["connect_args"] == {}

    # 2. Subprocess import of app.database with postgresql:// and sqlite:// URLs
    pg_check = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import app.database as db; "
                "assert db.DATABASE_URL.startswith('postgresql+psycopg2://'); "
                "assert db.engine.dialect.executemany_mode.name == "
                "'EXECUTEMANY_VALUES_PLUS_BATCH'"
            ),
        ],
        cwd=str(BACKEND_DIR),
        env={
            **os.environ,
            "PYTHONPATH": str(BACKEND_DIR),
            "DATABASE_URL": "postgresql://user:pass@localhost:5432/coffee_unit",
            "JWT_SECRET": "unit-test-jwt-secret-key-12345",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert pg_check.returncode == 0, pg_check.stderr

    sq_check = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import app.database as db; "
                "assert db.engine.dialect.name == 'sqlite'; "
                "assert db.connect_args == {'check_same_thread': False}"
            ),
        ],
        cwd=str(BACKEND_DIR),
        env={
            **os.environ,
            "PYTHONPATH": str(BACKEND_DIR),
            "DATABASE_URL": "sqlite:///:memory:",
            "JWT_SECRET": "unit-test-jwt-secret-key-12345",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert sq_check.returncode == 0, sq_check.stderr


def test_interleaved_duplicate_skus_preserve_insertion_order_with_single_batch_writes(
    test_env,
):
    client: TestClient = test_env["client"]
    tracker: QueryTracker = test_env["tracker"]
    p1, p2, p3 = test_env["product_ids"][:3]

    cart_items = [
        {"product_id": p3, "quantity": 2},
        {"product_id": p1, "quantity": 4},
        {"product_id": p3, "quantity": 3},
        {"product_id": p2, "quantity": 1},
        {"product_id": p1, "quantity": 5},
    ]

    tracker.reset()
    create_resp = client.post("/orders/", json={"items": cart_items})
    assert create_resp.status_code == 200, create_resp.text
    created = create_resp.json()

    assert len(tracker.product_selects) == 1
    assert len(tracker.product_updates) == 1
    assert len(tracker.order_inserts) == 1
    assert len(tracker.order_item_inserts) == 1
    assert [
        (it["product_id"], it["quantity"], it["product"]["stock"])
        for it in created["items"]
    ] == [
        (p3, 2, 15),
        (p1, 4, 11),
        (p3, 3, 15),
        (p2, 1, 19),
        (p1, 5, 11),
    ]
    item_ids = [it["id"] for it in created["items"]]
    assert item_ids == sorted(item_ids) and len(set(item_ids)) == 5

    tracker.reset()
    cancel_resp = client.post(f"/orders/{created['id']}/cancel")
    assert cancel_resp.status_code == 200, cancel_resp.text
    cancelled = cancel_resp.json()

    assert len(tracker.order_selects) == 1
    assert len(tracker.order_item_selects) == 1
    assert len(tracker.product_selects) == 1
    assert len(tracker.order_updates) == 1
    assert len(tracker.product_updates) == 1
    assert [
        (it["id"], it["product_id"], it["quantity"], it["product"]["stock"])
        for it in cancelled["items"]
    ] == [
        (item_ids[0], p3, 2, 20),
        (item_ids[1], p1, 4, 20),
        (item_ids[2], p3, 3, 20),
        (item_ids[3], p2, 1, 20),
        (item_ids[4], p1, 5, 20),
    ]


def test_large_cart_chunks_bulk_writes_at_500_rows(test_env):
    client: TestClient = test_env["client"]
    tracker: QueryTracker = test_env["tracker"]
    product_ids = _ensure_product_count(
        test_env["SessionLocal"], test_env["product_ids"], 505
    )

    tracker.reset()
    create_resp = client.post(
        "/orders/",
        json={"items": [{"product_id": pid, "quantity": 1} for pid in product_ids]},
    )
    assert create_resp.status_code == 200, create_resp.text
    created = create_resp.json()
    assert len(created["items"]) == 505
    assert [it["product_id"] for it in created["items"]] == product_ids
    assert len(tracker.product_updates) == 2
    assert len(tracker.order_inserts) == 1
    assert len(tracker.order_item_inserts) == 2

    tracker.reset()
    cancel_resp = client.post(f"/orders/{created['id']}/cancel")
    assert cancel_resp.status_code == 200, cancel_resp.text
    assert len(tracker.order_updates) == 1
    assert len(tracker.product_updates) == 2


def test_concurrent_cancels_restock_once_and_handle_status_races(tmp_path, monkeypatch):
    db_file = tmp_path / "concurrent_cancel.db"
    with isolated_db_env(
        f"sqlite:///{db_file}",
        sqlite_connect_args={"timeout": 30.0},
        sqlite_wal=True,
        sqlite_synchronous_normal=True,
        poolclass=QueuePool,
        pool_size=8,
        max_overflow=8,
        expire_on_commit=True,
    ) as (_, ConcurrentSessionLocal):
        seed_db = ConcurrentSessionLocal()
        try:
            user = models.User(
                username="barista", hashed_password="h", is_manager=False
            )
            products = [
                models.Product(name=f"Concurrent Coffee #{i}", price=4.0, stock=20)
                for i in range(1, 6)
            ]
            seed_db.add_all([user, *products])
            seed_db.commit()
            user_id = user.id
            product_ids = [p.id for p in products]
        finally:
            seed_db.close()

        emit_lock = threading.Lock()
        emitted: list[tuple[str, Any]] = []

        async def _record_emit(event_name: str, data: Any = None, *args, **kwargs):
            with emit_lock:
                emitted.append((event_name, data))

        monkeypatch.setattr(orders_router.sio, "emit", _record_emit)

        local_app = FastAPI()
        local_app.include_router(orders_router.router, prefix="/orders")
        local_app.dependency_overrides[auth.get_current_user] = lambda: models.User(
            id=user_id, username="barista", is_manager=False
        )

        with override_app_db(local_app, ConcurrentSessionLocal):
            with TestClient(local_app) as base_client:
                created = base_client.post(
                    "/orders/",
                    json={
                        "items": [
                            {"product_id": pid, "quantity": 3} for pid in product_ids
                        ]
                    },
                ).json()
                order_id = created["id"]

            emitted.clear()
            worker_count = 6
            barrier = threading.Barrier(worker_count)

            def _cancel_worker() -> tuple[int, dict[str, Any]]:
                with TestClient(local_app) as worker_client:
                    barrier.wait(timeout=5.0)
                    r = worker_client.post(f"/orders/{order_id}/cancel")
                    return r.status_code, r.json()

            with ThreadPoolExecutor(max_workers=worker_count) as pool:
                results = list(
                    pool.map(lambda _: _cancel_worker(), range(worker_count))
                )

            assert [code for code, _ in results] == [200] * worker_count
            for _, payload in results:
                assert payload["status"] == "cancelled"
                assert [it["product"]["stock"] for it in payload["items"]] == [20] * 5

            assert [name for name, _ in emitted] == ["stock_update", "order_cancelled"]

            check_db = ConcurrentSessionLocal()
            try:
                stocks = [
                    p.stock
                    for p in check_db.scalars(
                        select(models.Product).order_by(models.Product.id)
                    ).all()
                ]
                assert stocks == [20] * 5
            finally:
                check_db.close()

            # Deterministic race: order completed right before conditional UPDATE
            with TestClient(local_app) as race_client:
                created_race = race_client.post(
                    "/orders/",
                    json={
                        "items": [
                            {"product_id": product_ids[0], "quantity": 2},
                            {"product_id": product_ids[1], "quantity": 4},
                        ]
                    },
                ).json()
                race_order_id = created_race["id"]
                emitted.clear()

                flipped = False

                def _flip_to_completed(orm_execute_state):
                    nonlocal flipped
                    if not flipped and orm_execute_state.is_update:
                        stmt_str = str(orm_execute_state.statement)
                        if "orders" in stmt_str:
                            flipped = True
                            other_db = ConcurrentSessionLocal()
                            try:
                                other_db.execute(
                                    update(models.Order)
                                    .where(models.Order.id == race_order_id)
                                    .values(status="completed")
                                )
                                other_db.commit()
                            finally:
                                other_db.close()

                event.listen(
                    ConcurrentSessionLocal, "do_orm_execute", _flip_to_completed
                )
                try:
                    race_resp = race_client.post(f"/orders/{race_order_id}/cancel")
                finally:
                    event.remove(
                        ConcurrentSessionLocal, "do_orm_execute", _flip_to_completed
                    )

                assert flipped is True
                assert race_resp.status_code == 400
                assert (
                    race_resp.json()["detail"]
                    == "Cannot cancel order in current status"
                )
                assert emitted == []

            check_db = ConcurrentSessionLocal()
            try:
                p0 = check_db.scalars(
                    select(models.Product).where(models.Product.id == product_ids[0])
                ).one()
                p1 = check_db.scalars(
                    select(models.Product).where(models.Product.id == product_ids[1])
                ).one()
                assert (p0.stock, p1.stock) == (18, 16)
            finally:
                check_db.close()


def test_concurrent_cancels_on_postgresql_restock_exactly_once(pg_test_env):
    app: FastAPI = pg_test_env["app"]
    client: TestClient = pg_test_env["client"]
    product_ids: list[int] = pg_test_env["product_ids"][:6]
    emit_events = pg_test_env["emit_events"]
    SessionLocal = pg_test_env["SessionLocal"]

    created = client.post(
        "/orders/",
        json={"items": [{"product_id": pid, "quantity": 4} for pid in product_ids]},
    ).json()
    order_id = created["id"]
    emit_events.clear()

    worker_count = 6
    barrier = threading.Barrier(worker_count)

    def _pg_cancel_worker() -> tuple[int, dict[str, Any]]:
        with TestClient(app) as worker_client:
            barrier.wait(timeout=5.0)
            resp = worker_client.post(f"/orders/{order_id}/cancel")
            return resp.status_code, resp.json()

    with ThreadPoolExecutor(max_workers=worker_count) as pool:
        results = list(pool.map(lambda _: _pg_cancel_worker(), range(worker_count)))

    assert [code for code, _ in results] == [200] * worker_count
    for _, body in results:
        assert body["status"] == "cancelled"
        assert [it["product"]["stock"] for it in body["items"]] == [50] * 6

    assert [ev for ev, _ in emit_events] == ["stock_update", "order_cancelled"]

    db = SessionLocal()
    try:
        stocks = [
            p.stock
            for p in db.scalars(
                select(models.Product)
                .where(models.Product.id.in_(product_ids))
                .order_by(models.Product.id)
            ).all()
        ]
        assert stocks == [50] * 6
    finally:
        db.close()
