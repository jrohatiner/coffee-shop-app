import os
import sys
import tempfile
from datetime import date, datetime, time, timedelta
from pathlib import Path
from typing import Any
from unittest.mock import patch

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from tests.harness import (  # noqa: E402
    auth_headers,
    get_configured_database_url,
    isolated_db_env,
    isolated_sqlite_env,
    naive_utc,
    override_app_db,
)

# Point app.database at an isolated temp SQLite database during standalone import
_IMPORT_DB_NAME: str | None = None
if get_configured_database_url() is None:
    _IMPORT_DB = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
    _IMPORT_DB.close()
    _IMPORT_DB_NAME = _IMPORT_DB.name
    os.environ.setdefault("DATABASE_URL", f"sqlite:///{_IMPORT_DB_NAME}")
os.environ.setdefault("JWT_SECRET", "super-secret-test-key-for-auth-tests")

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import (  # noqa: E402
    Column,
    Index,
    Integer,
    MetaData,
    Select,
    String,
    Table,
    event,
    func,
    inspect,
    select,
    text,
)
from sqlalchemy.dialects import postgresql, sqlite  # noqa: E402
from sqlalchemy.exc import IntegrityError  # noqa: E402
from sqlalchemy.schema import CreateIndex  # noqa: E402

from app import auth, models  # noqa: E402
from app.database import Base  # noqa: E402
from app.main import app, ensure_indexes  # noqa: E402


def teardown_module(module):
    if _IMPORT_DB_NAME and os.path.exists(_IMPORT_DB_NAME):
        os.unlink(_IMPORT_DB_NAME)


@pytest.fixture()
def db_env(tmp_path):
    db_file = tmp_path / "test_coffee_shop.db"
    with isolated_db_env(f"sqlite:///{db_file}") as (engine, TestingSessionLocal):
        with override_app_db(app, TestingSessionLocal):
            client = TestClient(app)
            yield engine, TestingSessionLocal, client


def test_fresh_database_has_all_secondary_btree_indexes(db_env):
    engine, _, _ = db_env
    inspector = inspect(engine)

    assert set(Base.metadata.tables) == {
        "users",
        "products",
        "orders",
        "order_items",
        "sales_reports",
        "sales_rollup_outbox",
    }
    assert set(inspector.get_table_names()) == {
        "users",
        "products",
        "orders",
        "order_items",
        "sales_reports",
        "sales_rollup_outbox",
    }

    expected_indexes_by_table: dict[str, dict[str, tuple[str, ...]]] = {
        "users": {
            "ix_users_username": ("username",),
        },
        "products": {
            "ix_products_name": ("name",),
            "ix_products_name_id": ("name", "id"),
        },
        "orders": {
            "ix_orders_created_at_id": ("created_at", "id"),
            "ix_orders_status_created_at_id": ("status", "created_at", "id"),
            "ix_orders_user_id_created_at_id": ("user_id", "created_at", "id"),
            "ix_orders_user_id_status_created_at_id": (
                "user_id",
                "status",
                "created_at",
                "id",
            ),
        },
        "order_items": {
            "ix_order_items_order_id": ("order_id",),
            "ix_order_items_product_id_order_id_quantity": (
                "product_id",
                "order_id",
                "quantity",
            ),
        },
        "sales_reports": {
            "ix_sales_reports_report_type_created_at": ("report_type", "created_at"),
        },
        "sales_rollup_outbox": {
            "ix_sales_rollup_outbox_event_type_id": ("event_type", "id"),
        },
    }
    retired_legacy_indexes = {
        "ix_users_id",
        "ix_products_id",
        "ix_orders_id",
        "ix_orders_created_at",
        "ix_orders_status_created_at",
        "ix_orders_user_id",
        "ix_order_items_id",
        "ix_order_items_product_id",
        "ix_sales_reports_id",
    }
    assert ("order_id",) not in order_item_index_cols
    assert ("order_id", "product_id", "quantity") in order_item_index_cols
    assert ("product_id",) in order_item_index_cols
    assert ("product_id", "order_id", "quantity") in order_item_index_cols


def test_existing_database_receives_missing_indexes_on_startup(tmp_path):
    with isolated_sqlite_env(
        f"sqlite:///{tmp_path / 'legacy.db'}", init_schema=False
    ) as (legacy_engine, _):
        # Simulate an existing deployment created before secondary indexes existed
        with legacy_engine.begin() as conn:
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
                    "INSERT INTO users (id, username, hashed_password, is_manager) "
                    "VALUES (1, 'legacy_mgr', 'hash', 1)"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO orders (id, user_id, status, created_at) "
                    "VALUES (1, 1, 'completed', '2026-05-01 10:00:00.000000')"
                )
            )
            # Seed legacy redundant primary-key and prefix indexes
            conn.execute(text("CREATE INDEX ix_users_id ON users (id)"))
            conn.execute(text("CREATE INDEX ix_products_id ON products (id)"))
            conn.execute(text("CREATE INDEX ix_orders_id ON orders (id)"))
            conn.execute(
                text("CREATE INDEX ix_orders_created_at ON orders (created_at)")
            )
            conn.execute(
                text(
                    "CREATE INDEX ix_orders_status_created_at "
                    "ON orders (status, created_at)"
                )
            )
            conn.execute(text("CREATE INDEX ix_orders_user_id ON orders (user_id)"))
            conn.execute(text("CREATE INDEX ix_order_items_id ON order_items (id)"))
            conn.execute(
                text(
                    "CREATE INDEX ix_order_items_product_id ON order_items (product_id)"
                )
            )

        # Base.metadata.create_all alone skips indexes on pre-existing tables
        Base.metadata.create_all(bind=legacy_engine)
        with legacy_engine.begin() as conn:
            conn.execute(text("CREATE INDEX ix_sales_reports_id ON sales_reports (id)"))
        before_orders = {
            idx["name"] for idx in inspect(legacy_engine).get_indexes("orders")
        }
        assert "ix_orders_status_created_at" in before_orders
        assert "ix_orders_created_at_id" not in before_orders
        assert "ix_orders_status_created_at_id" not in before_orders
        assert "ix_orders_user_id_created_at_id" not in before_orders
        assert "ix_orders_user_id_status_created_at_id" not in before_orders

        backfill_checkouts: list[int] = []
        backfill_statements: list[str] = []

        def _on_checkout(_dbapi_conn, _conn_record, _conn_proxy):
            backfill_checkouts.append(1)

        def _on_execute(_conn, _cursor, statement, _params, _context, _executemany):
            backfill_statements.append(statement)

        event.listen(legacy_engine, "checkout", _on_checkout)
        event.listen(legacy_engine, "before_cursor_execute", _on_execute)
        try:
            ensure_indexes(bind_engine=legacy_engine)
            assert len(backfill_checkouts) == 1
            created_ddl = [
                stmt
                for stmt in backfill_statements
                if stmt.lstrip()
                .upper()
                .startswith(("CREATE INDEX", "CREATE UNIQUE INDEX"))
            ]
            dropped_ddl = [
                stmt
                for stmt in backfill_statements
                if stmt.lstrip().upper().startswith("DROP INDEX")
            ]
            assert len(created_ddl) == 9
            assert len(dropped_ddl) == 9

            # Composite supersets are created before legacy prefix indexes are dropped
            def _stmt_pos(needle: str) -> int:
                for pos, stmt in enumerate(backfill_statements):
                    if needle in stmt:
                        return pos
                raise AssertionError(f"Expected statement containing {needle!r}")

            assert _stmt_pos("CREATE INDEX ix_orders_created_at_id") < _stmt_pos(
                "DROP INDEX IF EXISTS ix_orders_created_at"
            )
            assert _stmt_pos("CREATE INDEX ix_orders_status_created_at_id") < _stmt_pos(
                "DROP INDEX IF EXISTS ix_orders_status_created_at"
            )
            assert _stmt_pos(
                "CREATE INDEX ix_orders_user_id_created_at_id"
            ) < _stmt_pos("DROP INDEX IF EXISTS ix_orders_user_id")
            assert _stmt_pos(
                "CREATE INDEX ix_order_items_product_id_order_id_quantity"
            ) < _stmt_pos("DROP INDEX IF EXISTS ix_order_items_product_id")

            backfill_checkouts.clear()
            backfill_statements.clear()

            ensure_indexes(bind_engine=legacy_engine)
            assert len(backfill_checkouts) == 1
            assert not any(
                stmt.lstrip()
                .upper()
                .startswith(("CREATE INDEX", "CREATE UNIQUE INDEX", "DROP INDEX"))
                for stmt in backfill_statements
            )
        finally:
            event.remove(legacy_engine, "checkout", _on_checkout)
            event.remove(legacy_engine, "before_cursor_execute", _on_execute)
        inspector = inspect(legacy_engine)
        retired_legacy_indexes = {
            "ix_users_id",
            "ix_products_id",
            "ix_orders_id",
            "ix_orders_created_at",
            "ix_orders_status_created_at",
            "ix_orders_user_id",
            "ix_order_items_id",
            "ix_order_items_product_id",
            "ix_sales_reports_id",
        }
        all_reflected_names = {
            idx["name"]
            for table_name in Base.metadata.tables
            for idx in inspector.get_indexes(table_name)
        }
        assert retired_legacy_indexes.isdisjoint(all_reflected_names)
        assert len(all_reflected_names) == 11
        assert {tuple(i["column_names"]) for i in inspector.get_indexes("orders")} == {
            ("created_at", "id"),
            ("status", "created_at", "id"),
            ("user_id", "created_at", "id"),
            ("user_id", "status", "created_at", "id"),
        }
        assert {
            tuple(i["column_names"]) for i in inspector.get_indexes("order_items")
        } >= {
            ("order_id", "product_id", "quantity"),
            ("product_id",),
            ("product_id", "order_id", "quantity"),
        }

        # Existing records remain intact
        with legacy_engine.connect() as conn:
            count = conn.execute(text("SELECT COUNT(*) FROM orders")).scalar_one()
            assert count == 1


def test_warm_startup_and_ensure_indexes_use_single_checkout_and_batched_reflection(
    tmp_path,
):
    with isolated_sqlite_env(f"sqlite:///{tmp_path / 'warm_startup.db'}") as (
        warm_engine,
        _,
    ):
        checkouts: list[int] = []
        statements: list[str] = []

        @event.listens_for(warm_engine, "checkout")
        def _record_checkout(_dbapi_conn, _conn_record, _conn_proxy):
            checkouts.append(1)

        @event.listens_for(warm_engine, "before_cursor_execute")
        def _record_statement(
            _conn, _cursor, statement, _params, _context, _executemany
        ):
            statements.append(statement)

        # 1. Standalone ensure_indexes(bind_engine=Engine) -> 1 checkout, 18 queries
        ensure_indexes(bind_engine=warm_engine)
        assert len(checkouts) == 1
        assert len(statements) == 18
        assert not any(
            stmt.lstrip().upper().startswith(("CREATE", "DROP")) for stmt in statements
        )

        # 2. Shared startup transaction (create_all + ensure_indexes) -> 1 checkout
        checkouts.clear()
        statements.clear()
        with warm_engine.begin() as conn:
            Base.metadata.create_all(bind=conn)
            ensure_indexes(bind_engine=conn)

        assert len(checkouts) == 1
        assert len(statements) == 24
        assert not any(
            stmt.lstrip().upper().startswith(("CREATE", "DROP")) for stmt in statements
        )


def test_ensure_indexes_handles_missing_tables_unnamed_and_duplicate_indexes(
    tmp_path,
):
    with isolated_sqlite_env(
        f"sqlite:///{tmp_path / 'empty.db'}", init_schema=False
    ) as (empty_engine, _):
        checkouts = []
        statements = []
        event.listen(empty_engine, "checkout", lambda *_args: checkouts.append(1))
        event.listen(
            empty_engine,
            "before_cursor_execute",
            lambda _c, _cur, stmt, *_a: statements.append(stmt),
        )

        # Calling ensure_indexes before tables exist skips absent tables without raising
        ensure_indexes(bind_engine=empty_engine)
        assert len(checkouts) == 1
        assert len(statements) == 1

        # Verify unnamed index fallback and same-pass duplicate named index protection
        custom_meta = MetaData()
        sample_table = Table(
            "sample_items",
            custom_meta,
            Column("id", Integer, primary_key=True),
            Column("code", String),
            Column("label", String),
        )
        unnamed_idx = Index(None, sample_table.c.code)
        dup_idx_one = Index("ix_sample_items_label", sample_table.c.label)
        dup_idx_two = Index("ix_sample_items_label", sample_table.c.label)
        sample_table.indexes.update({unnamed_idx, dup_idx_one, dup_idx_two})

        with empty_engine.begin() as conn:
            conn.execute(
                text(
                    "CREATE TABLE sample_items "
                    "(id INTEGER PRIMARY KEY, code VARCHAR, label VARCHAR)"
                )
            )

        checkouts.clear()
        statements.clear()
        with patch.object(Base, "metadata", custom_meta):
            with empty_engine.connect() as conn:
                ensure_indexes(bind_engine=conn)

        assert len(checkouts) == 1
        create_index_stmts = [
            stmt
            for stmt in statements
            if stmt.lstrip().upper().startswith("CREATE INDEX")
        ]
        assert len(create_index_stmts) == 2

        reflected_cols = {
            tuple(idx["column_names"])
            for idx in inspect(empty_engine).get_indexes("sample_items")
        }
        assert ("code",) in reflected_cols
        assert ("label",) in reflected_cols


def test_indexes_compile_cleanly_for_postgresql_and_sqlite():
    pg_dialect = postgresql.dialect()
    sq_dialect = sqlite.dialect()
    for table in Base.metadata.tables.values():
        for index in table.indexes:
            pg_ddl = str(CreateIndex(index).compile(dialect=pg_dialect))
            sq_ddl = str(CreateIndex(index).compile(dialect=sq_dialect))
            assert "CREATE" in pg_ddl and "INDEX" in pg_ddl
            assert "CREATE" in sq_ddl and "INDEX" in sq_ddl


def test_orders_date_filter_utc_boundaries_and_combined_status(db_env):
    _, SessionLocal, client = db_env
    db = SessionLocal()
    try:
        mgr = models.User(username="manager", hashed_password="h", is_manager=True)
        latte = models.Product(name="Latte", price=4.5, stock=100)
        db.add_all([mgr, latte])
        db.commit()
        db.refresh(mgr)
        db.refresh(latte)

        timestamps_and_statuses = [
            ("prev_day_end", naive_utc(2026, 11, 17, 23, 59, 59, 999999), "pending"),
            ("day_start", naive_utc(2026, 11, 18, 0, 0, 0, 0), "pending"),
            ("day_mid_completed", naive_utc(2026, 11, 18, 12, 30, 0, 0), "completed"),
            ("day_end", naive_utc(2026, 11, 18, 23, 59, 59, 999999), "pending"),
            ("next_day_start", naive_utc(2026, 11, 19, 0, 0, 0, 0), "pending"),
            ("leap_day", naive_utc(2024, 2, 29, 23, 59, 59, 0), "completed"),
            ("after_leap_day", naive_utc(2024, 3, 1, 0, 0, 0, 0), "completed"),
        ]
        label_to_id = {}
        for label, ts, st in timestamps_and_statuses:
            order = models.Order(user_id=mgr.id, status=st, created_at=ts)
            db.add(order)
            db.flush()
            db.add(models.OrderItem(order_id=order.id, product_id=latte.id, quantity=2))
            label_to_id[label] = order.id
        db.commit()
    finally:
        db.close()

    headers = auth_headers("manager")

    # 1. Date filter alone includes full 24h UTC window and excludes adjacent dates
    resp_date = client.get("/orders/?date_filter=2026-11-18", headers=headers)
    assert resp_date.status_code == 200
    returned_ids = {o["id"] for o in resp_date.json()}
    assert returned_ids == {
        label_to_id["day_start"],
        label_to_id["day_mid_completed"],
        label_to_id["day_end"],
    }

    # Verify OrderSummaryOut list response and OrderOut detail schema preservation
    sample = resp_date.json()[0]
    assert set(sample.keys()) == {"id", "status", "created_at", "total_price"}
    assert sample["total_price"] == 9.0
    detail_resp = client.get(f"/orders/{sample['id']}", headers=headers)
    assert detail_resp.status_code == 200
    detail = detail_resp.json()
    assert set(detail.keys()) == {
        "id",
        "user_id",
        "status",
        "created_at",
        "items",
        "total_price",
    }
    assert detail["total_price"] == 9.0
    assert len(detail["items"]) == 1
    assert set(detail["items"][0].keys()) == {
        "id",
        "product_id",
        "quantity",
        "product",
        "subtotal",
    }
    assert detail["items"][0]["subtotal"] == 9.0
    assert set(detail["items"][0]["product"].keys()) == {"id", "name", "price", "stock"}

    # 2. Combined status + date_filter
    resp_combo = client.get(
        "/orders/?status=pending&date_filter=2026-11-18", headers=headers
    )
    assert resp_combo.status_code == 200
    assert {o["id"] for o in resp_combo.json()} == {
        label_to_id["day_start"],
        label_to_id["day_end"],
    }

    # 3. Status alone
    resp_status = client.get("/orders/?status=completed", headers=headers)
    assert resp_status.status_code == 200
    assert {o["id"] for o in resp_status.json()} == {
        label_to_id["day_mid_completed"],
        label_to_id["leap_day"],
        label_to_id["after_leap_day"],
    }

    # 4. Leap-day boundary rollover
    resp_leap = client.get("/orders/?date_filter=2024-02-29", headers=headers)
    assert resp_leap.status_code == 200
    assert {o["id"] for o in resp_leap.json()} == {label_to_id["leap_day"]}

    # 5. Invalid date format still returns 422
    resp_invalid = client.get("/orders/?date_filter=not-a-date", headers=headers)
    assert resp_invalid.status_code == 422


def test_explain_query_plan_uses_indexes_across_all_five_routers(tmp_path):
    with isolated_sqlite_env(f"sqlite:///{tmp_path / 'isolated_sqlite_plan.db'}") as (
        engine,
        _,
    ):
        db = SessionLocal()
        try:
            target_day = date(2026, 11, 18)
            start_dt = datetime.combine(target_day, time.min)
            next_day_dt = start_dt + timedelta(days=1)

            total_price_subquery = (
                select(
                    func.coalesce(
                        func.sum(models.OrderItem.quantity * models.Product.price),
                        0.0,
                    )
                )
                .select_from(models.OrderItem)
                .join(models.Product, models.Product.id == models.OrderItem.product_id)
                .where(models.OrderItem.order_id == models.Order.id)
                .correlate(models.Order)
                .scalar_subquery()
            )

            queries = {
                "dashboard_recent_orders": (
                    db.query(models.Order)
                    .order_by(models.Order.created_at.desc())
                    .limit(10)
                ),
                "dashboard_recent_orders_with_total_price": (
                    select(
                        models.Order.id,
                        models.Order.status,
                        models.Order.created_at,
                        total_price_subquery.label("total_price"),
                    )
                    .order_by(models.Order.created_at.desc(), models.Order.id.desc())
                    .limit(10)
                ),
                "orders_list_with_total_price": (
                    select(
                        models.Order.id,
                        models.Order.status,
                        models.Order.created_at,
                        total_price_subquery.label("total_price"),
                    )
                    .order_by(models.Order.created_at.desc(), models.Order.id.desc())
                    .limit(101)
                ),
                "orders_by_status": (
                    db.query(models.Order).filter(models.Order.status == "pending")
                ),
                "orders_by_date_range": (
                    db.query(models.Order).filter(
                        models.Order.created_at >= start_dt,
                        models.Order.created_at < next_day_dt,
                    )
                ),
                "orders_by_status_and_date_range": (
                    db.query(models.Order).filter(
                        models.Order.status == "pending",
                        models.Order.created_at >= start_dt,
                        models.Order.created_at < next_day_dt,
                    )
                ),
                "order_items_by_order_id": (
                    db.query(models.OrderItem).filter(models.OrderItem.order_id == 1)
                ),
                "inventory_order_items_by_product_id": (
                    db.query(models.OrderItem)
                    .filter(models.OrderItem.product_id == 1)
                    .limit(1)
                ),
                "users_fk_orders_by_user_id": (
                    db.query(models.Order.id).filter(models.Order.user_id == 1)
                ),
                "staff_orders_unfiltered": (
                    select(
                        models.Order.id,
                        models.Order.status,
                        models.Order.created_at,
                    )
                    .where(models.Order.user_id == 1)
                    .order_by(models.Order.created_at.desc(), models.Order.id.desc())
                    .offset(0)
                    .limit(21)
                ),
                "staff_orders_by_date_range": (
                    select(
                        models.Order.id,
                        models.Order.status,
                        models.Order.created_at,
                    )
                    .where(
                        models.Order.user_id == 1,
                        models.Order.created_at >= start_dt,
                        models.Order.created_at < next_day_dt,
                    )
                    .order_by(models.Order.created_at.desc(), models.Order.id.desc())
                    .offset(0)
                    .limit(21)
                ),
                "staff_orders_by_status": (
                    select(
                        models.Order.id,
                        models.Order.status,
                        models.Order.created_at,
                    )
                    .where(
                        models.Order.user_id == 1,
                        models.Order.status == "pending",
                    )
                    .order_by(models.Order.created_at.desc(), models.Order.id.desc())
                    .offset(0)
                    .limit(21)
                ),
                "staff_orders_by_status_and_date_range": (
                    select(
                        models.Order.id,
                        models.Order.status,
                        models.Order.created_at,
                    )
                    .where(
                        models.Order.user_id == 1,
                        models.Order.status == "pending",
                        models.Order.created_at >= start_dt,
                        models.Order.created_at < next_day_dt,
                    )
                    .order_by(models.Order.created_at.desc(), models.Order.id.desc())
                    .offset(0)
                    .limit(21)
                ),
            }

            expected_index = {
                "dashboard_recent_orders": "ix_orders_created_at",
                "dashboard_recent_orders_with_total_price": (
                    "ix_order_items_order_id_product_id_quantity"
                ),
                "orders_list_with_total_price": (
                    "ix_order_items_order_id_product_id_quantity"
                ),
                "orders_by_status": "ix_orders_status_created_at",
                "orders_by_date_range": "ix_orders_created_at",
                "orders_by_status_and_date_range": "ix_orders_status_created_at",
                "order_items_by_order_id": (
                    "ix_order_items_order_id_product_id_quantity"
                ),
                "inventory_order_items_by_product_id": "ix_order_items_product_id",
                "users_fk_orders_by_user_id": "ix_orders_user_id",
                "staff_orders_unfiltered": "ix_orders_user_id_created_at_id",
                "staff_orders_by_date_range": "ix_orders_user_id_created_at_id",
                "staff_orders_by_status": "ix_orders_user_id_status_created_at_id",
                "staff_orders_by_status_and_date_range": (
                    "ix_orders_user_id_status_created_at_id"
                ),
            }
            covering_required = {
                "dashboard_recent_orders_with_total_price",
                "orders_list_with_total_price",
                "staff_orders_by_status",
                "staff_orders_by_status_and_date_range",
            }

            with engine.connect() as conn:
                for name, orm_query in queries.items():
                    stmt: Any = getattr(orm_query, "statement", orm_query)
                    compiled = stmt.compile(
                        dialect=sqlite.dialect(),
                        compile_kwargs={"literal_binds": True},
                    )
                    plan_rows = conn.execute(
                        text(f"EXPLAIN QUERY PLAN {compiled}")
                    ).fetchall()
                    details = " | ".join(str(row[-1]) for row in plan_rows)
                    assert (
                        "USING INDEX" in details or "USING COVERING INDEX" in details
                    ), f"{name} did not use an index: {details}"
                    if name in covering_required:
                        assert (
                            f"USING COVERING INDEX {expected_index[name]}" in details
                        ), (
                            f"{name} did not use covering index "
                            f"{expected_index[name]}: {details}"
                        )
                    assert expected_index[name] in details, (
                        f"{name} expected {expected_index[name]}, got: {details}"
                    )
                    assert "TEMP B-TREE" not in details, (
                        f"{name} used a temporary sort tree: {details}"
                    )
                assert expected_index[name] in details, (
                    f"{name} expected {expected_index[name]}, got: {details}"
                )
                assert "TEMP B-TREE" not in details, (
                    f"{name} used a temporary sort tree: {details}"
                )


def test_staff_orders_tie_break_ordering_and_partial_index_upgrade(db_env, tmp_path):
    _, SessionLocal, client = db_env
    db = SessionLocal()
    try:
        staff = models.User(
            username="tie_staff",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=False,
        )
        other = models.User(
            username="other_staff",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=False,
        )
        mgr = models.User(
            username="tie_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        db.add_all([staff, other, mgr])
        db.commit()
        for u in (staff, other, mgr):
            db.refresh(u)

        shared_ts = naive_utc(2026, 11, 18, 14, 0, 0)
        o1 = models.Order(user_id=staff.id, status="pending", created_at=shared_ts)
        o2 = models.Order(user_id=staff.id, status="pending", created_at=shared_ts)
        o3 = models.Order(user_id=staff.id, status="completed", created_at=shared_ts)
        o_other = models.Order(user_id=other.id, status="pending", created_at=shared_ts)
        o_null = models.Order(user_id=None, status="pending", created_at=shared_ts)
        db.add_all([o1, o2, o3, o_other, o_null])
        db.commit()
        for o in (o1, o2, o3, o_other, o_null):
            db.refresh(o)
        o1_id, o2_id, o3_id, o_other_id, o_null_id = (
            o1.id,
            o2.id,
            o3.id,
            o_other.id,
            o_null.id,
        )
    finally:
        db.close()

    staff_headers = auth_headers("tie_staff")
    mgr_headers = auth_headers("tie_mgr")

    # Unfiltered staff list orders identical timestamps by id DESC and sets X-Has-More
    resp_unfiltered = client.get("/orders/?limit=2&offset=0", headers=staff_headers)
    assert resp_unfiltered.status_code == 200
    assert resp_unfiltered.headers.get("X-Has-More") == "true"
    assert [o["id"] for o in resp_unfiltered.json()] == [o3_id, o2_id]

    resp_page2 = client.get("/orders/?limit=2&offset=2", headers=staff_headers)
    assert resp_page2.status_code == 200
    assert resp_page2.headers.get("X-Has-More") == "false"
    assert [o["id"] for o in resp_page2.json()] == [o1_id]

    # Status-filtered and date-filtered staff queries preserve id DESC tie-breaking
    for query in (
        "status=pending&limit=10",
        "status=pending&date_filter=2026-11-18&limit=10",
    ):
        resp_filtered = client.get(f"/orders/?{query}", headers=staff_headers)
        assert resp_filtered.status_code == 200
        assert resp_filtered.headers.get("X-Has-More") == "false"
        assert [o["id"] for o in resp_filtered.json()] == [o2_id, o1_id]

    # Manager query still includes null user_id and other staff orders
    resp_mgr = client.get("/orders/?status=pending", headers=mgr_headers)
    assert resp_mgr.status_code == 200
    assert [o["id"] for o in resp_mgr.json()] == [o_null_id, o_other_id, o2_id, o1_id]

    # Partial upgrade: dropping only the two staff composite indexes backfills 2 DDL
    upgrade_db = tmp_path / "partial_upgrade.db"
    with isolated_sqlite_env(f"sqlite:///{upgrade_db}", init_schema=False) as (
        upgrade_engine,
        _,
    ):
        with upgrade_engine.begin() as conn:
            Base.metadata.create_all(bind=conn)
            conn.execute(text("DROP INDEX ix_orders_user_id_created_at_id"))
            conn.execute(text("DROP INDEX ix_orders_user_id_status_created_at_id"))

        ddl_stmts = []
        event.listen(
            upgrade_engine,
            "before_cursor_execute",
            lambda _c, _cur, stmt, *_a: ddl_stmts.append(stmt),
        )
        ensure_indexes(bind_engine=upgrade_engine)
        created = [
            stmt
            for stmt in ddl_stmts
            if stmt.lstrip().upper().startswith("CREATE INDEX")
        ]
        assert len(created) == 2
        assert any("ix_orders_user_id_created_at_id" in s for s in created)
        assert any("ix_orders_user_id_status_created_at_id" in s for s in created)


def test_all_routers_preserve_contracts_and_foreign_keys(db_env):
    _, SessionLocal, client = db_env
    db = SessionLocal()
    try:
        mgr = models.User(
            username="mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        staff_with_orders = models.User(
            username="busy_staff",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=False,
        )
        staff_unused = models.User(
            username="former_staff",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=False,
        )
        used_prod = models.Product(name="Espresso", price=3.0, stock=50)
        unused_prod = models.Product(name="Seasonal Syrup", price=1.5, stock=10)
        db.add_all([mgr, staff_with_orders, staff_unused, used_prod, unused_prod])
        db.commit()
        for obj in [mgr, staff_with_orders, staff_unused, used_prod, unused_prod]:
            db.refresh(obj)

        for i in range(12):
            o = models.Order(
                user_id=staff_with_orders.id,
                status="completed",
                created_at=naive_utc(2026, 11, 1, 8, 0, 0) + timedelta(hours=i),
            )
            db.add(o)
            db.flush()
            db.add(models.OrderItem(order_id=o.id, product_id=used_prod.id, quantity=1))

        db.commit()
        used_prod_id = used_prod.id
        unused_prod_id = unused_prod.id
        staff_with_orders_id = staff_with_orders.id
        staff_unused_id = staff_unused.id
    finally:
        db.close()

    headers = auth_headers("mgr")

    # Dashboard returns live revenue (12 * $3.00 = $36.00) and 10 most recent orders
    dash = client.get("/dashboard/summary", headers=headers)
    assert dash.status_code == 200
    dash_data = dash.json()
    assert dash_data["totalSales"] == 36.0
    assert len(dash_data["recentOrders"]) == 10
    created_ats = [o["created_at"] for o in dash_data["recentOrders"]]
    assert created_ats == sorted(created_ats, reverse=True)

    # Reports aggregate live non-cancelled order revenue into UTC buckets
    # 2026-11-01 is a Sunday, so its ISO week starts on Monday 2026-10-26.
    for rtype, expected_bucket_date in [
        ("daily", "2026-11-01T00:00:00Z"),
        ("weekly", "2026-10-26T00:00:00Z"),
        ("monthly", "2026-11-01T00:00:00Z"),
    ]:
        rep = client.get(f"/reports/{rtype}", headers=headers)
        assert rep.status_code == 200
        assert rep.headers.get("X-Has-More") == "false"
        items = rep.json()
        assert len(items) == 1
        assert items[0]["report_type"] == rtype
        assert items[0]["total_sales"] == 36.0
        assert items[0]["created_at"] == expected_bucket_date
        assert set(items[0].keys()) == {
            "id",
            "report_type",
            "total_sales",
            "created_at",
        }

    # Inventory blocks deleting products in orders, allows deleting unused products
    del_used = client.delete(f"/inventory/{used_prod_id}", headers=headers)
    assert del_used.status_code == 400
    assert "existing orders" in del_used.json()["detail"]

    del_unused = client.delete(f"/inventory/{unused_prod_id}", headers=headers)
    assert del_unused.status_code == 200
    assert del_unused.json() == {"detail": "Product deleted"}

    # Users allows deleting staff with no orders, returns 400 when orders exist
    del_staff_ok = client.delete(f"/users/{staff_unused_id}", headers=headers)
    assert del_staff_ok.status_code == 200
    assert del_staff_ok.json() == {"detail": "User deleted"}

    del_staff_with_orders = client.delete(
        f"/users/{staff_with_orders_id}", headers=headers
    )
    assert del_staff_with_orders.status_code == 400
    assert "existing orders" in del_staff_with_orders.json()["detail"]

    # Non-manager staff can GET /inventory/ but gets 403 on manager routes/mutations
    staff_headers = auth_headers("busy_staff")
    inv_get = client.get("/inventory/", headers=staff_headers)
    assert inv_get.status_code == 200
    assert any(p["id"] == used_prod_id for p in inv_get.json())

    assert client.get("/dashboard/summary", headers=staff_headers).status_code == 403
    for rtype in ("daily", "weekly", "monthly"):
        assert client.get(f"/reports/{rtype}", headers=staff_headers).status_code == 403

    assert (
        client.post(
            "/inventory/",
            json={"name": "Staff Forbidden Item", "price": 2.5, "stock": 5},
            headers=staff_headers,
        ).status_code
        == 403
    )
    assert (
        client.put(
            f"/inventory/{used_prod_id}",
            json={"name": "Tampered Espresso", "price": 0.01, "stock": 999},
            headers=staff_headers,
        ).status_code
        == 403
    )
    assert (
        client.delete(f"/inventory/{used_prod_id}", headers=staff_headers).status_code
        == 403
    )
    assert client.get("/users/", headers=staff_headers).status_code == 403
    assert (
        client.post(
            "/users/",
            json={"username": "rogue", "password": "pw", "is_manager": True},
            headers=staff_headers,
        ).status_code
        == 403
    )
    del_user_resp = client.delete(
        f"/users/{staff_with_orders_id}",
        headers=staff_headers,
    )
    assert del_user_resp.status_code == 403


def test_reports_pagination_ordering_has_more_and_exact_multiples(db_env):
    _, SessionLocal, client = db_env
    db = SessionLocal()
    try:
        mgr = models.User(
            username="reports_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        db.add(mgr)
        db.commit()
    finally:
        db.close()

    headers = auth_headers("reports_mgr")

    # Empty tables return [] with X-Has-More: false
    for rtype in ("daily", "weekly", "monthly"):
        empty_resp = client.get(f"/reports/{rtype}", headers=headers)
        assert empty_resp.status_code == 200
        assert empty_resp.json() == []
        assert empty_resp.headers.get("X-Has-More") == "false"

    # Seed non-cancelled orders across 45 distinct UTC days spanning exactly
    # 20 distinct ISO weeks (Mondays 2026-01-05 .. 2026-05-18) and 5 distinct
    # UTC months (Jan..May 2026), plus a cancelled order in June that must be
    # excluded from all buckets.
    base_monday = naive_utc(2026, 1, 5, 12, 0, 0)
    db = SessionLocal()
    try:
        prod = models.Product(name="Drip Coffee", price=4.0, stock=500)
        db.add(prod)
        db.flush()

        order_dates: list[datetime] = []
        for w in range(20):
            order_dates.append(base_monday + timedelta(weeks=w))
        for w in range(12):
            order_dates.append(base_monday + timedelta(weeks=w, days=1))
            order_dates.append(base_monday + timedelta(weeks=w, days=2))
        order_dates.append(base_monday + timedelta(days=3))

        for idx, dt in enumerate(order_dates):
            order = models.Order(
                status="completed",
                created_at=dt,
            )
            db.add(order)
            db.flush()
            db.add(
                models.OrderItem(
                    order_id=order.id,
                    product_id=prod.id,
                    quantity=idx + 1,
                )
            )

        cancelled_order = models.Order(
            status="cancelled",
            created_at=naive_utc(2026, 6, 15, 12, 0, 0),
        )
        db.add(cancelled_order)
        db.flush()
        db.add(
            models.OrderItem(
                order_id=cancelled_order.id,
                product_id=prod.id,
                quantity=50,
            )
        )
        db.commit()

        expected_daily_dates = sorted(
            {dt.strftime("%Y-%m-%dT00:00:00Z") for dt in order_dates},
            reverse=True,
        )
        assert len(expected_daily_dates) == 45
    finally:
        db.close()

    # Daily page 1 (default limit=20, offset=0) -> 20 items, X-Has-More: true
    p1 = client.get("/reports/daily", headers=headers)
    assert p1.status_code == 200
    assert p1.headers.get("X-Has-More") == "true"
    p1_items = p1.json()
    assert len(p1_items) == 20
    assert [r["created_at"] for r in p1_items] == expected_daily_dates[:20]

    # Daily page 2 (limit=20, offset=20) -> 20 items, X-Has-More: true
    p2 = client.get("/reports/daily?limit=20&offset=20", headers=headers)
    assert p2.status_code == 200
    assert p2.headers.get("X-Has-More") == "true"
    p2_items = p2.json()
    assert len(p2_items) == 20
    assert [r["created_at"] for r in p2_items] == expected_daily_dates[20:40]

    # Daily page 3 (limit=20, offset=40) -> 5 items, X-Has-More: false
    p3 = client.get("/reports/daily?limit=20&offset=40", headers=headers)
    assert p3.status_code == 200
    assert p3.headers.get("X-Has-More") == "false"
    p3_items = p3.json()
    assert len(p3_items) == 5
    assert [r["created_at"] for r in p3_items] == expected_daily_dates[40:]

    # Exact multiple of limit (20 weekly buckets with default limit=20) ->
    # X-Has-More: false
    weekly_default = client.get("/reports/weekly", headers=headers)
    assert weekly_default.status_code == 200
    assert len(weekly_default.json()) == 20
    assert weekly_default.headers.get("X-Has-More") == "false"

    # Custom limit=5 across weekly buckets
    weekly_slice = client.get("/reports/weekly?limit=5&offset=0", headers=headers)
    assert weekly_slice.status_code == 200
    assert len(weekly_slice.json()) == 5
    assert weekly_slice.headers.get("X-Has-More") == "true"

    weekly_last = client.get("/reports/weekly?limit=5&offset=15", headers=headers)
    assert weekly_last.status_code == 200
    assert len(weekly_last.json()) == 5
    assert weekly_last.headers.get("X-Has-More") == "false"

    # Monthly with max limit=100 (5 distinct UTC months: May..Jan 2026)
    monthly_max = client.get("/reports/monthly?limit=100&offset=0", headers=headers)
    assert monthly_max.status_code == 200
    monthly_items = monthly_max.json()
    assert len(monthly_items) == 5
    assert monthly_max.headers.get("X-Has-More") == "false"
    assert [r["created_at"] for r in monthly_items] == [
        "2026-05-01T00:00:00Z",
        "2026-04-01T00:00:00Z",
        "2026-03-01T00:00:00Z",
        "2026-02-01T00:00:00Z",
        "2026-01-01T00:00:00Z",
    ]


def test_reports_pagination_bounds_return_422(db_env):
    _, SessionLocal, client = db_env
    db = SessionLocal()
    try:
        mgr = models.User(
            username="bounds_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        db.add(mgr)
        db.commit()
    finally:
        db.close()

    headers = auth_headers("bounds_mgr")

    for rtype in ("daily", "weekly", "monthly"):
        for invalid_query in (
            "limit=0",
            "limit=-1",
            "limit=101",
            "offset=-1",
        ):
            resp = client.get(f"/reports/{rtype}?{invalid_query}", headers=headers)
            assert resp.status_code == 422, (
                f"Expected 422 for /reports/{rtype}?{invalid_query}, "
                f"got {resp.status_code}"
            )


def test_sqlite_foreign_keys_enabled_on_every_checkout_and_order_item_fk_enforced(
    db_env, tmp_path
):
    import subprocess

    # 1. Verify default SQLite fallback in app.database enables PRAGMA foreign_keys=ON
    #    on initial connect AND re-enables it on every subsequent pool checkout.
    env = {k: v for k, v in os.environ.items() if k != "DATABASE_URL"}
    env["JWT_SECRET"] = "super-secret-test-key-for-fk-checkout"
    env["PYTHONPATH"] = str(BACKEND_DIR)
    check_script = (
        "from sqlalchemy import text\n"
        "from app import database\n"
        "assert database.engine.dialect.name == 'sqlite'\n"
        "with database.engine.connect() as conn:\n"
        "    assert conn.execute(text('PRAGMA foreign_keys')).scalar() == 1\n"
        "    conn.execute(text('PRAGMA foreign_keys=OFF'))\n"
        "    assert conn.execute(text('PRAGMA foreign_keys')).scalar() == 0\n"
        "with database.engine.connect() as conn2:\n"
        "    assert conn2.execute(text('PRAGMA foreign_keys')).scalar() == 1\n"
        "database.engine.dispose()\n"
    )
    proc = subprocess.run(
        [sys.executable, "-c", check_script],
        cwd=str(tmp_path),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"Subprocess failed: {proc.stderr}"

    # 2. Verify OrderItem.product_id foreign-key constraint on active test engine
    #    (PostgreSQL 15 when DATABASE_URL is set, SQLite with FK=ON when unset).
    engine, SessionLocal, client = db_env
    if engine.dialect.name == "sqlite":
        with engine.connect() as conn:
            assert conn.execute(text("PRAGMA foreign_keys")).scalar() == 1

    db = SessionLocal()
    try:
        mgr = models.User(
            username="fk_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        prod = models.Product(name="FK Roast", price=4.5, stock=10)
        db.add_all([mgr, prod])
        db.commit()
        db.refresh(mgr)
        db.refresh(prod)

        order = models.Order(user_id=mgr.id, status="pending")
        db.add(order)
        db.commit()
        db.refresh(order)

        # Invalid product_id violates foreign key constraint on both Postgres & SQLite
        db.add(models.OrderItem(order_id=order.id, product_id=999999, quantity=1))
        with pytest.raises(IntegrityError):
            db.commit()
        db.rollback()

        valid_item = models.OrderItem(order_id=order.id, product_id=prod.id, quantity=2)
        db.add(valid_item)
        db.commit()
        item_id = valid_item.id
        prod_id = prod.id
    finally:
        db.close()

    # REST DELETE /inventory/{id} still guards referenced products with HTTP 400
    headers = auth_headers("fk_mgr")
    del_resp = client.delete(f"/inventory/{prod_id}", headers=headers)
    assert del_resp.status_code == 400
    assert "existing orders" in del_resp.json()["detail"]

    # Direct SQL Product deletion honors ON DELETE SET NULL on order_items.product_id
    with engine.begin() as conn:
        conn.execute(text("DELETE FROM products WHERE id = :pid"), {"pid": prod_id})

    db = SessionLocal()
    try:
        refreshed_item = db.get(models.OrderItem, item_id)
        assert refreshed_item is not None
        assert refreshed_item.product_id is None
    finally:
        db.close()
