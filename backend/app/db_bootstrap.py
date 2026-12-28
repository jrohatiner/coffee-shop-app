import logging
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from sqlalchemy import inspect, text
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.engine.reflection import Inspector
from sqlalchemy.exc import SQLAlchemyError

from . import models as _models  # noqa: F401
from .config import is_production_env
from .database import Base, _parse_bool_env, engine
from .sales_rollups import ensure_sales_rollups

logger = logging.getLogger(__name__)

# Deterministic 64-bit PostgreSQL advisory lock key for serialized schema bootstrap.
DB_BOOTSTRAP_ADVISORY_LOCK_KEY = 4_850_171_590_624_363_586
PRODUCTS_TRGM_INDEX_NAME = "ix_products_name_trgm"
LEGACY_REDUNDANT_INDEXES_BY_TABLE: dict[str, tuple[str, ...]] = {
    "users": ("ix_users_id",),
    "products": ("ix_products_id",),
    "orders": (
        "ix_orders_id",
        "ix_orders_created_at",
        "ix_orders_status_created_at",
        "ix_orders_user_id",
    ),
    "order_items": (
        "ix_order_items_id",
        "ix_order_items_product_id",
    ),
    "sales_reports": ("ix_sales_reports_id",),
}


def _format_qualified_index_name(
    conn: Connection, index_name: str, schema: str | None = None
) -> str:
    preparer = conn.dialect.identifier_preparer
    quoted_index = preparer.quote(index_name)
    if schema is not None:
        return f"{preparer.quote_schema(schema)}.{quoted_index}"
    return quoted_index


def should_auto_init_db() -> bool:
    """Return True only for opt-in non-production lifespan DB bootstrap."""
    if is_production_env():
        return False
    return _parse_bool_env("AUTO_INIT_DB", False)


@contextmanager
def _postgres_advisory_lock(bind_engine: Engine) -> Iterator[Connection | None]:
    """Hold a PostgreSQL session advisory lock on an AUTOCOMMIT connection."""
    if bind_engine.dialect.name != "postgresql":
        yield None
        return

    with bind_engine.connect().execution_options(
        isolation_level="AUTOCOMMIT"
    ) as autocommit_conn:
        autocommit_conn.execute(
            text("SELECT pg_advisory_lock(:lock_key)"),
            {"lock_key": DB_BOOTSTRAP_ADVISORY_LOCK_KEY},
        )
        try:
            yield autocommit_conn
        finally:
            autocommit_conn.execute(
                text("SELECT pg_advisory_unlock(:lock_key)"),
                {"lock_key": DB_BOOTSTRAP_ADVISORY_LOCK_KEY},
            )


def _ensure_postgres_trgm_index_autocommit(autocommit_conn: Connection) -> None:
    """Create pg_trgm extension and concurrent GIN index outside any transaction."""
    if autocommit_conn.in_transaction():
        raise RuntimeError(
            "PostgreSQL CREATE INDEX CONCURRENTLY must run on an AUTOCOMMIT "
            "connection outside any transaction block."
        )

    try:
        autocommit_conn.execute(text("CREATE EXTENSION IF NOT EXISTS pg_trgm"))
    except SQLAlchemyError as exc:
        logger.warning(
            "Unable to enable PostgreSQL pg_trgm extension; skipping "
            "ix_products_name_trgm GIN index creation: %s",
            exc,
        )
        return

    autocommit_conn.execute(
        text(
            "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_products_name_trgm "
            "ON products USING gin (name gin_trgm_ops)"
        )
    )


def ensure_indexes_on_connection(
    conn: Connection,
    *,
    inspector: Inspector | None = None,
    tables_by_schema: dict[str | None, set[str]] | None = None,
    existing_indexes_by_table: (
        dict[tuple[str | None, str], dict[str, dict[str, Any]]] | None
    ) = None,
) -> tuple[
    dict[str | None, set[str]],
    dict[tuple[str | None, str], dict[str, dict[str, Any]]],
]:
    """Ensure all SQLAlchemy model indexes exist using a single Inspector pass."""
    active_inspector = inspector if inspector is not None else inspect(conn)
    resolved_tables_by_schema: dict[str | None, set[str]] = (
        tables_by_schema if tables_by_schema is not None else {}
    )
    resolved_indexes_by_table: dict[
        tuple[str | None, str], dict[str, dict[str, Any]]
    ] = existing_indexes_by_table if existing_indexes_by_table is not None else {}

    for table in Base.metadata.tables.values():
        if table.schema not in resolved_tables_by_schema:
            resolved_tables_by_schema[table.schema] = set(
                active_inspector.get_table_names(schema=table.schema)
            )
        if table.name not in resolved_tables_by_schema[table.schema]:
            continue

        table_key = (table.schema, table.name)
        if table_key not in resolved_indexes_by_table:
            table_indexes: dict[str, dict[str, Any]] = {}
            for idx in active_inspector.get_indexes(table.name, schema=table.schema):
                idx_name = idx.get("name")
                if idx_name is not None:
                    table_indexes[idx_name] = dict(idx)
            resolved_indexes_by_table[table_key] = table_indexes
        existing_indexes = resolved_indexes_by_table[table_key]

        for index in table.indexes:
            if index.name is None:
                index.create(bind=conn, checkfirst=True)
            elif index.name not in existing_indexes:
                index.create(bind=conn, checkfirst=False)
                existing_indexes[index.name] = {
                    "name": index.name,
                    "unique": bool(index.unique),
                }

        active_index_names = {
            index.name for index in table.indexes if index.name is not None
        }
        for legacy_index_name in LEGACY_REDUNDANT_INDEXES_BY_TABLE.get(table.name, ()):
            if (
                legacy_index_name in existing_indexes
                and legacy_index_name not in active_index_names
            ):
                qualified_name = _format_qualified_index_name(
                    conn, legacy_index_name, schema=table.schema
                )
                conn.execute(text(f"DROP INDEX IF EXISTS {qualified_name}"))
                existing_indexes.pop(legacy_index_name, None)

    return resolved_tables_by_schema, resolved_indexes_by_table


def _needs_postgres_trgm_index(
    tables_by_schema: dict[str | None, set[str]],
    existing_indexes_by_table: dict[tuple[str | None, str], dict[str, dict[str, Any]]],
) -> bool:
    products_table = Base.metadata.tables.get("products")
    products_schema = products_table.schema if products_table is not None else None
    if "products" not in tables_by_schema.get(products_schema, set()):
        return False
    products_indexes = existing_indexes_by_table.get((products_schema, "products"), {})
    return PRODUCTS_TRGM_INDEX_NAME not in products_indexes


def ensure_postgres_trgm_index(
    bind_engine: Engine | Connection,
    *,
    tables_by_schema: dict[str | None, set[str]] | None = None,
    existing_indexes_by_table: (
        dict[tuple[str | None, str], dict[str, dict[str, Any]]] | None
    ) = None,
    autocommit_conn: Connection | None = None,
) -> None:
    """Ensure the PostgreSQL pg_trgm GIN index exists on an AUTOCOMMIT connection."""
    if bind_engine.dialect.name != "postgresql":
        return

    if tables_by_schema is not None and existing_indexes_by_table is not None:
        if not _needs_postgres_trgm_index(tables_by_schema, existing_indexes_by_table):
            return

    if autocommit_conn is not None:
        _ensure_postgres_trgm_index_autocommit(autocommit_conn)
        return

    if isinstance(bind_engine, Engine):
        with bind_engine.connect().execution_options(
            isolation_level="AUTOCOMMIT"
        ) as conn:
            _ensure_postgres_trgm_index_autocommit(conn)
        return

    if bind_engine.in_transaction():
        # PostgreSQL rejects CREATE INDEX CONCURRENTLY inside a transaction block.
        return

    _ensure_postgres_trgm_index_autocommit(
        bind_engine.execution_options(isolation_level="AUTOCOMMIT")
    )


def ensure_indexes(bind_engine: Engine | Connection = engine) -> None:
    """Ensure model indexes and (outside transactions on Postgres) the trgm index."""
    if isinstance(bind_engine, Connection):
        if bind_engine.in_transaction():
            ensure_indexes_on_connection(bind_engine)
            return
        with bind_engine.begin():
            tables_by_schema, existing_indexes_by_table = ensure_indexes_on_connection(
                bind_engine
            )
        ensure_postgres_trgm_index(
            bind_engine,
            tables_by_schema=tables_by_schema,
            existing_indexes_by_table=existing_indexes_by_table,
        )
        return

    with bind_engine.begin() as conn:
        tables_by_schema, existing_indexes_by_table = ensure_indexes_on_connection(conn)
    ensure_postgres_trgm_index(
        bind_engine,
        tables_by_schema=tables_by_schema,
        existing_indexes_by_table=existing_indexes_by_table,
    )


def bootstrap_database(bind_engine: Engine = engine) -> None:
    """Idempotently initialize schema, indexes, and sales rollups."""
    with _postgres_advisory_lock(bind_engine) as autocommit_conn:
        with bind_engine.begin() as conn:
            inspector = inspect(conn)
            tables_by_schema: dict[str | None, set[str]] = {}
            for table in Base.metadata.sorted_tables:
                if table.schema not in tables_by_schema:
                    tables_by_schema[table.schema] = set(
                        inspector.get_table_names(schema=table.schema)
                    )

            missing_tables = [
                table
                for table in Base.metadata.sorted_tables
                if table.name not in tables_by_schema[table.schema]
            ]
            if missing_tables:
                Base.metadata.create_all(
                    bind=conn,
                    tables=missing_tables,
                    checkfirst=False,
                )
                inspector = inspect(conn)
                for table in missing_tables:
                    tables_by_schema.setdefault(table.schema, set()).add(table.name)

            tables_by_schema, existing_indexes_by_table = ensure_indexes_on_connection(
                conn,
                inspector=inspector,
                tables_by_schema=tables_by_schema,
            )
            ensure_sales_rollups(
                bind_engine=conn,
                inspector=inspector,
                tables_by_schema=tables_by_schema,
                existing_indexes_by_table=existing_indexes_by_table,
            )

        if bind_engine.dialect.name == "postgresql":
            ensure_postgres_trgm_index(
                bind_engine,
                tables_by_schema=tables_by_schema,
                existing_indexes_by_table=existing_indexes_by_table,
                autocommit_conn=autocommit_conn,
            )


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    bootstrap_database(engine)
    logger.info("Database bootstrap complete.")


if __name__ == "__main__":
    main()
