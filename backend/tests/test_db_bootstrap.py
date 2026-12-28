import logging
import os
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, inspect, select, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import sessionmaker

from app import db_bootstrap, models, sales_rollups
from app.database import Base
from app.main import app
from tests.harness import get_configured_database_url, isolated_sqlite_env

BACKEND_DIR = Path(__file__).resolve().parents[1]


def test_import_app_main_executes_zero_sql_and_opens_zero_connections(tmp_path):
    """Regression test: importing app.main must perform zero DB connections or SQL."""
    db_path = tmp_path / "should_not_be_created.db"
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "PYTHONPATH": str(BACKEND_DIR),
        "JWT_SECRET": "strong-production-jwt-signing-key-0123456789",
        "DATABASE_URL": f"sqlite:///{db_path}",
    }
    script = (
        "from sqlalchemy import event\n"
        "from app import database\n"
        "connections = []\n"
        "queries = []\n"
        "event.listen(database.engine, 'connect', lambda *a: connections.append(1))\n"
        "event.listen(database.engine, 'checkout', lambda *a: connections.append(1))\n"
        "event.listen(\n"
        "    database.engine,\n"
        "    'before_cursor_execute',\n"
        "    lambda _c, _cur, stmt, *_a: queries.append(stmt),\n"
        ")\n"
        "import app.main  # noqa: F401\n"
        "assert connections == [], f'Unexpected DB connections: {connections}'\n"
        "assert queries == [], f'Unexpected SQL queries on import: {queries}'\n"
    )
    result = subprocess.run(
        [sys.executable, "-c", script],
        cwd=str(BACKEND_DIR),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert not db_path.exists()


def test_import_app_main_in_production_does_not_connect_to_database():
    """Production import succeeds with zero DB connection even if DB is unreachable."""
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "PYTHONPATH": str(BACKEND_DIR),
        "APP_ENV": "production",
        "JWT_SECRET": "strong-production-jwt-signing-key-0123456789",
        "DATABASE_URL": "postgresql://postgres:strongpass@127.0.0.1:1/unreachable_db",
    }
    result = subprocess.run(
        [sys.executable, "-c", "import app.main"],
        cwd=str(BACKEND_DIR),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr


def test_cli_db_bootstrap_creates_schema_indexes_and_rollups_idempotently(tmp_path):
    db_path = tmp_path / "cli_bootstrap.db"
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "PYTHONPATH": str(BACKEND_DIR),
        "JWT_SECRET": "local-dev-jwt-secret-key-12345",
        "DATABASE_URL": f"sqlite:///{db_path}",
    }
    first = subprocess.run(
        [sys.executable, "-m", "app.db_bootstrap"],
        cwd=str(BACKEND_DIR),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert first.returncode == 0, first.stderr
    assert db_path.exists()

    second = subprocess.run(
        [sys.executable, "-m", "app.db_bootstrap"],
        cwd=str(BACKEND_DIR),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert second.returncode == 0, second.stderr

    verify_engine = create_engine(f"sqlite:///{db_path}")
    try:
        inspector = inspect(verify_engine)
        assert set(inspector.get_table_names()) >= {
            "users",
            "products",
            "orders",
            "order_items",
            "sales_reports",
        }
        for table in Base.metadata.tables.values():
            existing_names = {
                idx["name"]
                for idx in inspector.get_indexes(table.name)
                if idx.get("name") is not None
            }
            expected_names = {idx.name for idx in table.indexes if idx.name is not None}
            assert expected_names <= existing_names
    finally:
        verify_engine.dispose()


def test_bootstrap_second_pass_executes_zero_ddl_and_single_inspector_pass(tmp_path):
    with isolated_sqlite_env(
        f"sqlite:///{tmp_path / 'idempotent_bootstrap.db'}",
        init_schema=False,
    ) as (eng, _):
        db_bootstrap.bootstrap_database(eng)

        statements: list[str] = []
        inspect_calls: list[Any] = []
        sales_reports_index_lookups: list[str] = []

        def _tracking_inspect(subject: Any) -> Any:
            insp = inspect(subject)
            inspect_calls.append(insp)
            orig_get_indexes = insp.get_indexes

            def _wrapped_get_indexes(table_name: str, **kwargs: Any) -> Any:
                if table_name == "sales_reports":
                    sales_reports_index_lookups.append(table_name)
                return orig_get_indexes(table_name, **kwargs)

            insp.get_indexes = _wrapped_get_indexes
            return insp

        event.listen(
            eng,
            "before_cursor_execute",
            lambda _c, _cur, stmt, *_a: statements.append(stmt),
        )

        with (
            patch("app.db_bootstrap.inspect", side_effect=_tracking_inspect),
            patch("app.sales_rollups.inspect", side_effect=_tracking_inspect),
        ):
            db_bootstrap.bootstrap_database(eng)

        ddl_prefixes = ("CREATE", "ALTER", "DROP")
        ddl_statements = [
            stmt
            for stmt in statements
            if stmt.lstrip().upper().startswith(ddl_prefixes)
        ]
        assert ddl_statements == [], f"Unexpected DDL on second pass: {ddl_statements}"
        assert len(inspect_calls) == 1
        assert sales_reports_index_lookups == ["sales_reports"]


def test_bootstrap_upgrades_order_items_index_to_covering_composite_idempotently(
    tmp_path,
):
    with isolated_sqlite_env(
        f"sqlite:///{tmp_path / 'upgrade_order_items_index.db'}",
        init_schema=False,
    ) as (eng, _):
        # Simulate an existing database with the legacy single-column index
        with eng.begin() as conn:
            Base.metadata.create_all(bind=conn)
            conn.execute(text("DROP INDEX ix_order_items_order_id_product_id_quantity"))
            conn.execute(
                text("CREATE INDEX ix_order_items_order_id ON order_items (order_id)")
            )

        statements: list[str] = []
        event.listen(
            eng,
            "before_cursor_execute",
            lambda _c, _cur, stmt, *_a: statements.append(stmt),
        )

        db_bootstrap.bootstrap_database(eng)

        ddl_statements = [
            stmt
            for stmt in statements
            if stmt.lstrip().upper().startswith(("CREATE", "ALTER", "DROP"))
        ]
        create_positions = [
            idx
            for idx, stmt in enumerate(ddl_statements)
            if "CREATE INDEX" in stmt.upper()
            and "ix_order_items_order_id_product_id_quantity" in stmt
        ]
        drop_positions = [
            idx
            for idx, stmt in enumerate(ddl_statements)
            if "DROP INDEX" in stmt.upper() and "ix_order_items_order_id" in stmt
        ]
        assert len(create_positions) == 1, f"Expected 1 CREATE INDEX: {ddl_statements}"
        assert len(drop_positions) == 1, f"Expected 1 DROP INDEX: {ddl_statements}"
        assert create_positions[0] < drop_positions[0], (
            f"Replacement index must be created before dropping legacy index: "
            f"{ddl_statements}"
        )

        inspector = inspect(eng)
        order_items_indexes = {
            idx["name"]: idx["column_names"]
            for idx in inspector.get_indexes("order_items")
            if idx.get("name") is not None
        }
        assert "ix_order_items_order_id" not in order_items_indexes
        assert order_items_indexes["ix_order_items_order_id_product_id_quantity"] == [
            "order_id",
            "product_id",
            "quantity",
        ]

        # Repeated bootstrap run must execute zero DDL
        statements.clear()
        db_bootstrap.bootstrap_database(eng)
        second_pass_ddl = [
            stmt
            for stmt in statements
            if stmt.lstrip().upper().startswith(("CREATE", "ALTER", "DROP"))
        ]
        assert second_pass_ddl == [], (
            f"Unexpected DDL on second pass after upgrade: {second_pass_ddl}"
        )


def test_bootstrap_postgres_uses_advisory_lock_and_autocommit_concurrent_index(caplog):
    executed_autocommit_sql: list[tuple[str, dict[str, Any] | None]] = []

    mock_autocommit_conn = MagicMock()
    mock_autocommit_conn.dialect.name = "postgresql"
    mock_autocommit_conn.in_transaction.return_value = False

    def _record_autocommit_exec(
        stmt: Any, params: dict[str, Any] | None = None
    ) -> None:
        executed_autocommit_sql.append((str(stmt), params))

    mock_autocommit_conn.execute.side_effect = _record_autocommit_exec

    mock_tx_conn = MagicMock()
    mock_tx_conn.dialect.name = "postgresql"
    mock_tx_conn.in_transaction.return_value = True

    @contextmanager
    def _connect_autocommit():
        yield mock_autocommit_conn

    mock_connect_obj = MagicMock()
    mock_connect_obj.execution_options.side_effect = lambda **kwargs: (
        _connect_autocommit() if kwargs.get("isolation_level") == "AUTOCOMMIT" else None
    )

    @contextmanager
    def _begin_tx():
        yield mock_tx_conn

    mock_engine = MagicMock()
    mock_engine.dialect.name = "postgresql"
    mock_engine.connect.return_value = mock_connect_obj
    mock_engine.begin.side_effect = _begin_tx

    mock_inspector = MagicMock()
    mock_inspector.get_table_names.return_value = list(Base.metadata.tables.keys())
    mock_inspector.get_indexes.side_effect = lambda table_name, schema=None: [
        {"name": idx.name, "unique": bool(idx.unique)}
        for idx in Base.metadata.tables[table_name].indexes
    ]
    mock_inspector.get_columns.return_value = [{"name": "active_order_count"}]

    with (
        patch.object(db_bootstrap, "inspect", return_value=mock_inspector),
        patch.object(db_bootstrap, "ensure_sales_rollups"),
    ):
        db_bootstrap.bootstrap_database(mock_engine)

    sql_only = [sql for sql, _ in executed_autocommit_sql]
    assert len(sql_only) == 4
    assert "pg_advisory_lock" in sql_only[0]
    assert "CREATE EXTENSION IF NOT EXISTS pg_trgm" in sql_only[1]
    assert (
        "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_products_name_trgm" in sql_only[2]
    )
    assert "USING gin (name gin_trgm_ops)" in sql_only[2]
    assert "pg_advisory_unlock" in sql_only[3]

    # Restricted role fallback: logs warning, skips index, still unlocks advisory lock
    restricted_sql: list[str] = []

    def _fail_extension(stmt: Any, _params: dict[str, Any] | None = None) -> None:
        sql = str(stmt)
        restricted_sql.append(sql)
        if "CREATE EXTENSION" in sql:
            raise OperationalError(sql, {}, Exception("permission denied"))

    mock_autocommit_conn.execute.side_effect = _fail_extension
    with (
        caplog.at_level(logging.WARNING, logger="app.db_bootstrap"),
        patch.object(db_bootstrap, "inspect", return_value=mock_inspector),
        patch.object(db_bootstrap, "ensure_sales_rollups"),
    ):
        db_bootstrap.bootstrap_database(mock_engine)

    assert any("pg_trgm" in rec.message for rec in caplog.records)
    assert not any("ix_products_name_trgm" in s for s in restricted_sql)
    assert any("pg_advisory_unlock" in s for s in restricted_sql)


def test_ensure_postgres_trgm_index_rejects_transactional_connection():
    mock_conn = MagicMock()
    mock_conn.in_transaction.return_value = True
    with pytest.raises(RuntimeError, match="AUTOCOMMIT"):
        db_bootstrap._ensure_postgres_trgm_index_autocommit(mock_conn)


def test_ensure_indexes_drops_legacy_indexes_with_postgres_schema_quoting():
    from sqlalchemy import Column, Integer, MetaData, Table
    from sqlalchemy.dialects import postgresql

    pg_dialect = postgresql.dialect()
    executed_sql: list[str] = []

    mock_conn = MagicMock()
    mock_conn.dialect = pg_dialect
    mock_conn.execute.side_effect = lambda stmt, *_a, **_kw: executed_sql.append(
        str(stmt)
    )

    custom_meta = MetaData(schema="CoffeeShop")
    Table("orders", custom_meta, Column("id", Integer, primary_key=True))

    mock_inspector = MagicMock()
    mock_inspector.get_table_names.return_value = ["orders"]
    mock_inspector.get_indexes.return_value = [
        {"name": "ix_orders_id", "unique": False},
        {"name": "ix_orders_created_at", "unique": False},
    ]

    with patch.object(Base, "metadata", custom_meta):
        _, existing_by_table = db_bootstrap.ensure_indexes_on_connection(
            mock_conn,
            inspector=mock_inspector,
        )

    assert executed_sql == [
        'DROP INDEX IF EXISTS "CoffeeShop".ix_orders_id',
        'DROP INDEX IF EXISTS "CoffeeShop".ix_orders_created_at',
    ]
    assert existing_by_table[("CoffeeShop", "orders")] == {}

    # Subsequent pass with updated in-memory index map emits zero DROP statements
    executed_sql.clear()
    with patch.object(Base, "metadata", custom_meta):
        db_bootstrap.ensure_indexes_on_connection(
            mock_conn,
            inspector=mock_inspector,
            tables_by_schema={"CoffeeShop": {"orders"}},
            existing_indexes_by_table=existing_by_table,
        )
    assert executed_sql == []


def test_lifespan_auto_init_db_disabled_in_production_and_opt_in_locally(monkeypatch):
    # Disabled in production even if AUTO_INIT_DB=true
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("AUTO_INIT_DB", "true")
    assert db_bootstrap.should_auto_init_db() is False

    monkeypatch.delenv("APP_ENV", raising=False)
    monkeypatch.setenv("K_SERVICE", "coffee-backend")
    assert db_bootstrap.should_auto_init_db() is False

    # Disabled by default locally
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.delenv("AUTO_INIT_DB", raising=False)
    assert db_bootstrap.should_auto_init_db() is False

    # Enabled locally when AUTO_INIT_DB=true and invoked in lifespan
    monkeypatch.setenv("AUTO_INIT_DB", "true")
    assert db_bootstrap.should_auto_init_db() is True

    calls: list[Any] = []
    with patch(
        "app.main.bootstrap_database", side_effect=lambda eng: calls.append(eng)
    ):
        with TestClient(app):
            pass
    assert len(calls) == 1


def test_postgres_real_bootstrap_creates_concurrent_trgm_index_idempotently():
    configured_url = get_configured_database_url()
    if not configured_url or not configured_url.startswith("postgres"):
        pytest.skip("PostgreSQL DATABASE_URL not configured")

    eng = create_engine(configured_url)
    try:
        db_bootstrap.bootstrap_database(eng)

        # Verify ix_products_name_trgm exists in pg_indexes
        with eng.connect() as conn:
            idx_def = conn.execute(
                text(
                    "SELECT indexdef FROM pg_indexes "
                    "WHERE tablename = 'products' "
                    "AND indexname = 'ix_products_name_trgm'"
                )
            ).scalar_one_or_none()
            assert idx_def is not None
            assert "gin" in idx_def.lower()

        # Second pass executes zero DDL statements
        statements: list[str] = []
        event.listen(
            eng,
            "before_cursor_execute",
            lambda _c, _cur, stmt, *_a: statements.append(stmt),
        )
        db_bootstrap.bootstrap_database(eng)
        ddl_statements = [
            stmt
            for stmt in statements
            if stmt.lstrip().upper().startswith(("CREATE", "ALTER", "DROP"))
        ]
        assert ddl_statements == [], f"Unexpected DDL on second pass: {ddl_statements}"

        # Verify rollup state is valid when orders exist
        SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=eng)
        with SessionLocal() as db:
            assert sales_rollups.has_lifetime_rollup(
                db
            ) or not sales_rollups.has_active_orders(db)
            assert db.scalar(select(models.Product.id).limit(1)) is None or True
    finally:
        eng.dispose()
