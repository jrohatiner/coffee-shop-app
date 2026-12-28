from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from functools import lru_cache
from threading import Lock
from typing import TYPE_CHECKING, Any
from weakref import WeakKeyDictionary, WeakSet

from sqlalchemy import bindparam, delete, event, func, inspect, select, text, union_all
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.engine.reflection import Inspector
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement, TextClause

from app import database, models, schemas

if TYPE_CHECKING:
    from fastapi import FastAPI

logger = logging.getLogger(__name__)

LIFETIME_REPORT_TYPE = "lifetime"
PERIOD_REPORT_TYPES: tuple[str, ...] = ("daily", "weekly", "monthly")
ROLLUP_TYPE_RANK: dict[str, int] = {
    "daily": 0,
    "weekly": 1,
    "monthly": 2,
    LIFETIME_REPORT_TYPE: 3,
}
LIFETIME_BUCKET_START = datetime(1970, 1, 1, tzinfo=UTC)
ROLLUP_UPSERT_BATCH_SIZE = 200

OUTBOX_EVENT_ORDER_DELTA = "order_delta"
OUTBOX_EVENT_PRICE_CHANGE = "price_change"
OUTBOX_BATCH_SIZE = 200
ROLLUP_WORKER_POLL_INTERVAL_SECONDS = 2.0
ROLLUP_WORKER_COALESCE_DELAY_SECONDS = 0.05
ROLLUP_ADVISORY_LOCK_KEY = 628318530717958647

_POSTGRES_TRUNC_UNIT: dict[str, str] = {
    "daily": "day",
    "weekly": "week",
    "monthly": "month",
}

_INITIALIZED_ENGINES_LOCK = Lock()
_INITIALIZED_ENGINES: WeakSet[Engine] = WeakSet()
_SQLITE_DRAIN_LOCKS_GUARD = Lock()
_SQLITE_DRAIN_LOCKS: WeakKeyDictionary[Engine, Lock] = WeakKeyDictionary()


@dataclass
class _SqliteOutboxHintState:
    generation: int = 0
    clean_generation: int | None = None


_SQLITE_OUTBOX_STATE_LOCK = Lock()
_SQLITE_OUTBOX_STATES: WeakKeyDictionary[Engine, _SqliteOutboxHintState] = (
    WeakKeyDictionary()
)
_SESSION_OUTBOX_DIRTY_KEY = "_sales_rollup_outbox_dirty"


def _get_sqlite_outbox_state(target_engine: Engine) -> _SqliteOutboxHintState:
    state = _SQLITE_OUTBOX_STATES.get(target_engine)
    if state is None:
        state = _SqliteOutboxHintState()
        _SQLITE_OUTBOX_STATES[target_engine] = state
    return state


def _get_sqlite_outbox_generation(bind: Engine | Connection) -> int:
    target_engine = _resolve_engine(bind)
    if target_engine.dialect.name != "sqlite":
        return 0
    with _SQLITE_OUTBOX_STATE_LOCK:
        return _get_sqlite_outbox_state(target_engine).generation


def _is_sqlite_outbox_clean(bind: Engine | Connection) -> bool:
    target_engine = _resolve_engine(bind)
    if target_engine.dialect.name != "sqlite":
        return False
    with _SQLITE_OUTBOX_STATE_LOCK:
        state = _SQLITE_OUTBOX_STATES.get(target_engine)
        return state is not None and state.clean_generation == state.generation


def _mark_sqlite_outbox_dirty(bind: Engine | Connection) -> None:
    target_engine = _resolve_engine(bind)
    if target_engine.dialect.name != "sqlite":
        return
    with _SQLITE_OUTBOX_STATE_LOCK:
        state = _get_sqlite_outbox_state(target_engine)
        state.generation += 1
        state.clean_generation = None


def _mark_sqlite_outbox_clean_if_unchanged(
    bind: Engine | Connection,
    expected_generation: int,
) -> None:
    target_engine = _resolve_engine(bind)
    if target_engine.dialect.name != "sqlite":
        return
    with _SQLITE_OUTBOX_STATE_LOCK:
        state = _get_sqlite_outbox_state(target_engine)
        if state.generation == expected_generation:
            state.clean_generation = expected_generation


def reset_sqlite_outbox_clean_hint(bind: Engine | Connection | None = None) -> None:
    with _SQLITE_OUTBOX_STATE_LOCK:
        if bind is None:
            _SQLITE_OUTBOX_STATES.clear()
        else:
            _SQLITE_OUTBOX_STATES.pop(_resolve_engine(bind), None)


def _mark_outbox_enqueued(db: Session) -> None:
    bind = db.get_bind()
    if _resolve_engine(bind).dialect.name != "sqlite":
        return
    _mark_sqlite_outbox_dirty(bind)
    db.info[_SESSION_OUTBOX_DIRTY_KEY] = True


@event.listens_for(Session, "after_commit")
def _on_session_after_commit(session: Session) -> None:
    if session.info.pop(_SESSION_OUTBOX_DIRTY_KEY, False):
        _mark_sqlite_outbox_dirty(session.get_bind())


@event.listens_for(Session, "after_rollback")
def _on_session_after_rollback(session: Session) -> None:
    session.info.pop(_SESSION_OUTBOX_DIRTY_KEY, None)


def _get_sqlite_drain_lock(bind: Engine | Connection) -> Lock:
    target_engine = _resolve_engine(bind)
    with _SQLITE_DRAIN_LOCKS_GUARD:
        lock = _SQLITE_DRAIN_LOCKS.get(target_engine)
        if lock is None:
            lock = Lock()
            _SQLITE_DRAIN_LOCKS[target_engine] = lock
        return lock


def _resolve_engine(bind: Engine | Connection) -> Engine:
    return bind.engine if isinstance(bind, Connection) else bind


def is_sales_rollups_initialized(
    bind_or_session: Session | Engine | Connection,
) -> bool:
    bind = (
        bind_or_session.get_bind()
        if isinstance(bind_or_session, Session)
        else bind_or_session
    )
    target_engine = _resolve_engine(bind)
    with _INITIALIZED_ENGINES_LOCK:
        return target_engine in _INITIALIZED_ENGINES


def mark_sales_rollups_initialized(bind: Engine | Connection) -> None:
    target_engine = _resolve_engine(bind)
    with _INITIALIZED_ENGINES_LOCK:
        _INITIALIZED_ENGINES.add(target_engine)


def reset_sales_rollups_initialized(bind: Engine | Connection | None = None) -> None:
    with _INITIALIZED_ENGINES_LOCK:
        if bind is None:
            _INITIALIZED_ENGINES.clear()
        else:
            _INITIALIZED_ENGINES.discard(_resolve_engine(bind))
    reset_sqlite_outbox_clean_hint(bind)


@event.listens_for(models.SalesReport.__table__, "after_drop")
def _on_sales_reports_table_dropped(
    _target: Any, connection: Connection, **_kw: Any
) -> None:
    reset_sales_rollups_initialized(connection)


@event.listens_for(models.SalesRollupOutbox.__table__, "after_drop")
def _on_sales_rollup_outbox_table_dropped(
    _target: Any, connection: Connection, **_kw: Any
) -> None:
    reset_sqlite_outbox_clean_hint(connection)


def _build_uniform_batch_upsert_sql(row_count: int) -> TextClause:
    if row_count <= 0:
        raise ValueError("row_count must be positive")
    values_sql = ",\n        ".join(
        f"(:report_type_{idx}, :created_at_{idx}, :initial_sales, :initial_count)"
        for idx in range(row_count)
    )
    stmt = text(
        f"""
        INSERT INTO sales_reports (
            report_type, created_at, total_sales, active_order_count
        )
        VALUES
            {values_sql}
        ON CONFLICT (report_type, created_at) DO UPDATE SET
            total_sales = CASE
                WHEN sales_reports.active_order_count + :count_delta > 0
                THEN sales_reports.total_sales + :sales_delta
                ELSE 0.0
            END,
            active_order_count = CASE
                WHEN sales_reports.active_order_count + :count_delta > 0
                THEN sales_reports.active_order_count + :count_delta
                ELSE 0
            END
        """
    )
    return stmt.bindparams(
        *(
            bindparam(f"created_at_{idx}", type_=models._UTCDateTime())
            for idx in range(row_count)
        )
    )


@lru_cache(maxsize=32)
def _build_per_row_batch_upsert_sql(row_count: int) -> TextClause:
    if row_count <= 0:
        raise ValueError("row_count must be positive")
    values_sql = ",\n        ".join(
        f"(:report_type_{idx}, :created_at_{idx}, :sales_delta_{idx}, "
        f":count_delta_{idx})"
        for idx in range(row_count)
    )
    stmt = text(
        f"""
        INSERT INTO sales_reports (
            report_type, created_at, total_sales, active_order_count
        )
        VALUES
            {values_sql}
        ON CONFLICT (report_type, created_at) DO UPDATE SET
            total_sales = CASE
                WHEN sales_reports.active_order_count + excluded.active_order_count > 0
                THEN sales_reports.total_sales + excluded.total_sales
                ELSE 0.0
            END,
            active_order_count = CASE
                WHEN sales_reports.active_order_count + excluded.active_order_count > 0
                THEN sales_reports.active_order_count + excluded.active_order_count
                ELSE 0
            END
        """
    )
    return stmt.bindparams(
        *(
            bindparam(f"created_at_{idx}", type_=models._UTCDateTime())
            for idx in range(row_count)
        )
    )


_UPSERT_ROLLUP_SQL = _build_uniform_batch_upsert_sql(1)
_BATCH_UPSERT_ROLLUP_SQL = _build_uniform_batch_upsert_sql(4)


@lru_cache(maxsize=16)
def _build_batch_sales_delta_upsert_sql(batch_size: int) -> TextClause:
    if batch_size <= 0:
        raise ValueError("batch_size must be positive")
    values_sql = ", ".join(
        f"(:report_type_{idx}, :created_at_{idx}, :sales_delta_{idx}, 0)"
        for idx in range(batch_size)
    )
    return text(
        f"""
        INSERT INTO sales_reports (
            report_type, created_at, total_sales, active_order_count
        )
        VALUES {values_sql}
        ON CONFLICT (report_type, created_at) DO UPDATE SET
            total_sales = CASE
                WHEN sales_reports.active_order_count > 0
                THEN sales_reports.total_sales + excluded.total_sales
                ELSE 0.0
            END,
            active_order_count = CASE
                WHEN sales_reports.active_order_count > 0
                THEN sales_reports.active_order_count
                ELSE 0
            END
        """
    ).bindparams(
        *(
            bindparam(f"created_at_{idx}", type_=models._UTCDateTime())
            for idx in range(batch_size)
        )
    )


def bucket_expression(dialect_name: str, report_type: str) -> ColumnElement[Any]:
    if dialect_name == "sqlite":
        if report_type == "daily":
            return func.date(models.Order.created_at)
        if report_type == "weekly":
            return func.date(models.Order.created_at, "-6 days", "weekday 1")
        if report_type == "monthly":
            return func.date(models.Order.created_at, "start of month")
        raise ValueError(f"Unsupported report_type: {report_type}")

    trunc_unit = _POSTGRES_TRUNC_UNIT.get(report_type)
    if trunc_unit is None:
        raise ValueError(f"Unsupported report_type: {report_type}")
    return func.date_trunc(trunc_unit, models.Order.created_at)


def normalize_bucket_start(bucket: Any) -> datetime:
    if isinstance(bucket, datetime):
        if bucket.tzinfo is None:
            return bucket.replace(tzinfo=UTC)
        return bucket.astimezone(UTC)
    if isinstance(bucket, date):
        return datetime(bucket.year, bucket.month, bucket.day, tzinfo=UTC)
    parsed = date.fromisoformat(str(bucket)[:10])
    return datetime(parsed.year, parsed.month, parsed.day, tzinfo=UTC)


def compute_bucket_starts(created_at: datetime) -> list[tuple[str, datetime]]:
    """Return all affected rollup buckets in deterministic lock order."""
    utc_dt = (
        created_at.replace(tzinfo=UTC)
        if created_at.tzinfo is None
        else created_at.astimezone(UTC)
    )
    day_start = datetime(utc_dt.year, utc_dt.month, utc_dt.day, tzinfo=UTC)
    week_start = day_start - timedelta(days=day_start.weekday())
    month_start = datetime(utc_dt.year, utc_dt.month, 1, tzinfo=UTC)
    return [
        ("daily", day_start),
        ("weekly", week_start),
        ("monthly", month_start),
        (LIFETIME_REPORT_TYPE, LIFETIME_BUCKET_START),
    ]


def has_lifetime_rollup(db: Session) -> bool:
    return (
        db.scalar(
            select(models.SalesReport.id).where(
                models.SalesReport.report_type == LIFETIME_REPORT_TYPE,
                models.SalesReport.created_at == LIFETIME_BUCKET_START,
            )
        )
        is not None
    )


def has_active_orders(
    db: Session,
    *,
    exclude_order_id: int | None = None,
    exclude_order_ids: set[int] | None = None,
) -> bool:
    stmt = (
        select(models.Order.id)
        .join(models.OrderItem, models.OrderItem.order_id == models.Order.id)
        .where(
            models.Order.status != schemas.OrderStatus.CANCELLED.value,
            models.OrderItem.product_id.is_not(None),
        )
        .limit(1)
    )
    if exclude_order_id is not None:
        stmt = stmt.where(models.Order.id != exclude_order_id)
    if exclude_order_ids:
        stmt = stmt.where(models.Order.id.notin_(exclude_order_ids))
    return db.scalar(stmt) is not None


def _upsert_rollup_bucket_orm(
    db: Session,
    report_type: str,
    bucket_start: datetime,
    sales_delta: float,
    order_count_delta: int,
) -> None:
    if sales_delta == 0.0 and order_count_delta == 0:
        return

    initial_count = max(0, order_count_delta)
    initial_sales = float(sales_delta) if initial_count > 0 else 0.0

    existing = db.scalars(
        select(models.SalesReport)
        .where(
            models.SalesReport.report_type == report_type,
            models.SalesReport.created_at == bucket_start,
        )
        .with_for_update()
    ).first()
    if existing is None:
        db.add(
            models.SalesReport(
                report_type=report_type,
                created_at=bucket_start,
                total_sales=initial_sales,
                active_order_count=initial_count,
            )
        )
    else:
        next_count = existing.active_order_count + order_count_delta
        if next_count <= 0:
            existing.active_order_count = 0
            existing.total_sales = 0.0
        else:
            existing.active_order_count = next_count
            existing.total_sales = float(existing.total_sales) + sales_delta


def apply_order_sales_delta(
    db: Session,
    created_at: datetime,
    sales_delta: float,
    order_count_delta: int,
) -> None:
    """Atomically apply a sales and order-count delta in deterministic lock order."""
    if sales_delta == 0.0 and order_count_delta == 0:
        return

    buckets = compute_bucket_starts(created_at)
    dialect_name = db.get_bind().dialect.name
    if dialect_name in ("sqlite", "postgresql"):
        initial_count = max(0, order_count_delta)
        initial_sales = float(sales_delta) if initial_count > 0 else 0.0
        params: dict[str, Any] = {
            "initial_sales": initial_sales,
            "initial_count": initial_count,
            "sales_delta": float(sales_delta),
            "count_delta": int(order_count_delta),
        }
        for idx, (report_type, bucket_start) in enumerate(buckets):
            params[f"report_type_{idx}"] = report_type
            params[f"created_at_{idx}"] = bucket_start
        stmt = (
            _BATCH_UPSERT_ROLLUP_SQL
            if len(buckets) == 4
            else _build_uniform_batch_upsert_sql(len(buckets))
        )
        db.execute(stmt, params)
        return

    for report_type, bucket_start in buckets:
        _upsert_rollup_bucket_orm(
            db,
            report_type=report_type,
            bucket_start=bucket_start,
            sales_delta=sales_delta,
            order_count_delta=order_count_delta,
        )


def apply_multi_bucket_sales_deltas(
    db: Session,
    bucket_deltas: dict[tuple[str, datetime], float],
    *,
    batch_size: int = ROLLUP_UPSERT_BATCH_SIZE,
) -> None:
    """Apply revenue-only deltas across multiple buckets in deterministic lock order."""
    if batch_size <= 0:
        raise ValueError("batch_size must be positive")

    ordered_entries = sorted(
        (
            (report_type, bucket_start, float(delta))
            for (report_type, bucket_start), delta in bucket_deltas.items()
            if delta != 0.0
        ),
        key=lambda entry: (ROLLUP_TYPE_RANK[entry[0]], entry[1]),
    )
    if not ordered_entries:
        return

    dialect_name = db.get_bind().dialect.name
    if dialect_name in ("sqlite", "postgresql"):
        for start in range(0, len(ordered_entries), batch_size):
            chunk = ordered_entries[start : start + batch_size]
            params: dict[str, Any] = {}
            for idx, (report_type, bucket_start, delta) in enumerate(chunk):
                params[f"report_type_{idx}"] = report_type
                params[f"created_at_{idx}"] = bucket_start
                params[f"sales_delta_{idx}"] = delta
            db.execute(_build_batch_sales_delta_upsert_sql(len(chunk)), params)
        return

    for report_type, bucket_start, delta in ordered_entries:
        _upsert_rollup_bucket_orm(
            db,
            report_type=report_type,
            bucket_start=bucket_start,
            sales_delta=delta,
            order_count_delta=0,
        )


def record_order_created(
    db: Session,
    order: models.Order,
    order_total: float,
    *,
    has_active_items: bool,
) -> None:
    if order.status == schemas.OrderStatus.CANCELLED.value or not has_active_items:
        return
    if (
        is_sales_rollups_initialized(db)
        or has_lifetime_rollup(db)
        or not has_active_orders(db, exclude_order_id=order.id)
    ):
        apply_order_sales_delta(db, order.created_at, order_total, 1)
    else:
        backfill_sales_reports(db)


def record_order_status_transition(
    db: Session,
    order: models.Order,
    *,
    was_active: bool,
    is_active: bool,
    order_total: float,
    has_active_items: bool,
) -> None:
    if was_active == is_active or not has_active_items:
        return
    if not is_sales_rollups_initialized(db) and not has_lifetime_rollup(db):
        backfill_sales_reports(db)
        return
    if was_active and not is_active:
        apply_order_sales_delta(db, order.created_at, -order_total, -1)
    else:
        apply_order_sales_delta(db, order.created_at, order_total, 1)


def reconcile_product_price_change(
    db: Session,
    product_id: int,
    old_price: float,
    new_price: float,
) -> None:
    price_delta = float(new_price) - float(old_price)
    if price_delta == 0.0:
        return

    if not is_sales_rollups_initialized(db) and not has_lifetime_rollup(db):
        if has_active_orders(db):
            backfill_sales_reports(db)
        return

    dialect_name = db.get_bind().dialect.name
    day_bucket_col = bucket_expression(dialect_name, "daily").label("day_bucket")
    affected_days = db.execute(
        select(
            day_bucket_col,
            func.coalesce(func.sum(models.OrderItem.quantity), 0),
        )
        .select_from(models.OrderItem)
        .join(models.Order, models.Order.id == models.OrderItem.order_id)
        .where(
            models.OrderItem.product_id == product_id,
            models.Order.status != schemas.OrderStatus.CANCELLED.value,
        )
        .group_by(day_bucket_col)
    ).all()
    if not affected_days:
        return

    bucket_deltas: dict[tuple[str, datetime], float] = {}
    for day_bucket, total_quantity in affected_days:
        quantity = int(total_quantity or 0)
        if quantity == 0:
            continue
        day_start = normalize_bucket_start(day_bucket)
        day_delta = float(quantity) * price_delta
        for key in compute_bucket_starts(day_start):
            bucket_deltas[key] = bucket_deltas.get(key, 0.0) + day_delta

    apply_multi_bucket_sales_deltas(db, bucket_deltas)


def ensure_sales_rollup_schema(
    conn: Connection,
    *,
    inspector: Inspector | None = None,
    table_names: set[str] | None = None,
    existing_indexes: dict[str, dict[str, Any]] | None = None,
) -> None:
    """Ensure legacy sales_reports tables have active_order_count and a unique index."""
    active_inspector = inspector if inspector is not None else inspect(conn)
    known_tables = (
        table_names
        if table_names is not None
        else set(active_inspector.get_table_names())
    )
    if "sales_reports" not in known_tables:
        return

    existing_columns = {
        col["name"] for col in active_inspector.get_columns("sales_reports")
    }
    if "active_order_count" not in existing_columns:
        conn.execute(
            text(
                "ALTER TABLE sales_reports "
                "ADD COLUMN active_order_count INTEGER NOT NULL DEFAULT 0"
            )
        )

    resolved_indexes = (
        existing_indexes
        if existing_indexes is not None
        else {
            idx["name"]: dict(idx)
            for idx in active_inspector.get_indexes("sales_reports")
            if idx.get("name") is not None
        }
    )
    target_idx = resolved_indexes.get("ix_sales_reports_report_type_created_at")
    if target_idx is not None and not target_idx.get("unique"):
        conn.execute(text("DELETE FROM sales_reports"))
        conn.execute(text("DROP INDEX ix_sales_reports_report_type_created_at"))
        conn.execute(
            text(
                "CREATE UNIQUE INDEX ix_sales_reports_report_type_created_at "
                "ON sales_reports (report_type, created_at)"
            )
        )


def backfill_sales_reports(
    db: Session,
    *,
    force: bool = False,
    verify: bool = False,
) -> bool:
    """Idempotently populate sales_reports from existing non-cancelled orders.

    By default (`force=False, verify=False`), this performs O(1) guard checks
    on the `lifetime` rollup row and `has_active_orders` (`LIMIT 1`), avoiding
    historical scans on warm boots and empty databases. Pass `verify=True` to
    reconcile existing rollups against live order totals in a single daily scan,
    or `force=True` to unconditionally rebuild all rollups in a single daily
    scan.
    """
    if not force and not verify:
        if has_lifetime_rollup(db):
            return False
        if not has_active_orders(db):
            has_any_rollup = (
                db.scalar(select(models.SalesReport.id).limit(1)) is not None
            )
            if not has_any_rollup:
                return False
            db.execute(delete(models.SalesReport))
            db.flush()
            return True

    dialect_name = db.get_bind().dialect.name
    daily_bucket_col = bucket_expression(dialect_name, "daily").label("bucket")
    daily_rows = db.execute(
        select(
            daily_bucket_col,
            func.coalesce(
                func.sum(models.OrderItem.quantity * models.Product.price), 0.0
            ),
            func.count(func.distinct(models.Order.id)),
        )
        .select_from(models.Order)
        .join(models.OrderItem, models.OrderItem.order_id == models.Order.id)
        .join(models.Product, models.Product.id == models.OrderItem.product_id)
        .where(models.Order.status != schemas.OrderStatus.CANCELLED.value)
        .group_by(daily_bucket_col)
    ).all()

    bucket_totals: dict[tuple[str, datetime], float] = {}
    bucket_counts: dict[tuple[str, datetime], int] = {}
    for bucket_value, total_value, order_count in daily_rows:
        day_start = normalize_bucket_start(bucket_value)
        day_sales = float(total_value or 0.0)
        day_count = int(order_count or 0)
        for report_type, bucket_start in compute_bucket_starts(day_start):
            key = (report_type, bucket_start)
            bucket_totals[key] = bucket_totals.get(key, 0.0) + day_sales
            bucket_counts[key] = bucket_counts.get(key, 0) + day_count

    lifetime_key = (LIFETIME_REPORT_TYPE, LIFETIME_BUCKET_START)
    live_order_count = bucket_counts.get(lifetime_key, 0)
    live_total = bucket_totals.get(lifetime_key, 0.0)

    if verify and not force:
        lifetime_row = db.scalars(
            select(models.SalesReport).where(
                models.SalesReport.report_type == LIFETIME_REPORT_TYPE,
                models.SalesReport.created_at == LIFETIME_BUCKET_START,
            )
        ).first()
        if live_order_count == 0 and lifetime_row is None:
            has_any_rollup = (
                db.scalar(select(models.SalesReport.id).limit(1)) is not None
            )
            if not has_any_rollup:
                return False
        elif (
            lifetime_row is not None
            and lifetime_row.active_order_count == live_order_count
            and abs(round(float(lifetime_row.total_sales), 2) - round(live_total, 2))
            < 0.005
        ):
            return False

    db.execute(delete(models.SalesReport))

    if live_order_count == 0:
        db.flush()
        return True

    rollup_rows = [
        models.SalesReport(
            report_type=report_type,
            created_at=bucket_start,
            total_sales=bucket_totals[(report_type, bucket_start)],
            active_order_count=bucket_counts[(report_type, bucket_start)],
        )
        for report_type, bucket_start in sorted(
            bucket_totals.keys(),
            key=lambda key: (ROLLUP_TYPE_RANK[key[0]], key[1]),
        )
    ]
    db.add_all(rollup_rows)
    db.flush()
    return True


def ensure_rollups_initialized_for_read(db: Session) -> bool:
    """Lazy backfill fallback for tests/environments that seed orders directly."""
    if has_lifetime_rollup(db):
        return False
    if not has_active_orders(db):
        return False
    changed = backfill_sales_reports(db)
    if changed:
        db.commit()
    return changed


def ensure_sales_rollups(
    bind_engine: Engine | Connection,
    *,
    inspector: Inspector | None = None,
    tables_by_schema: dict[str | None, set[str]] | None = None,
    existing_indexes_by_table: (
        dict[tuple[str | None, str], dict[str, dict[str, Any]]] | None
    ) = None,
) -> None:
    """Run rollup schema checks and O(1)-guarded backfill on startup."""
    sales_reports_table = models.SalesReport.__table__
    sales_schema = sales_reports_table.schema
    table_names = (
        tables_by_schema.get(sales_schema) if tables_by_schema is not None else None
    )
    existing_indexes = (
        existing_indexes_by_table.get((sales_schema, "sales_reports"))
        if existing_indexes_by_table is not None
        else None
    )

    def _run_on_conn(conn: Connection) -> None:
        ensure_sales_rollup_schema(
            conn,
            inspector=inspector,
            table_names=table_names,
            existing_indexes=existing_indexes,
        )
        with Session(bind=conn, autoflush=False, expire_on_commit=False) as db:
            if has_lifetime_rollup(db):
                return
            if not has_active_orders(db):
                return
            backfill_sales_reports(db)

    if isinstance(bind_engine, Connection):
        if bind_engine.in_transaction():
            _run_on_conn(bind_engine)
        else:
            with bind_engine.begin():
                _run_on_conn(bind_engine)
    else:
        with bind_engine.begin() as conn:
            _run_on_conn(conn)

    mark_sales_rollups_initialized(bind_engine)


def enqueue_order_sales_delta(
    db: Session,
    *,
    order_id: int | None,
    created_at: datetime,
    sales_delta: float,
    order_count_delta: int,
) -> bool:
    """Record an immutable order rollup delta in the transactional outbox."""
    if sales_delta == 0.0 and order_count_delta == 0:
        return False
    db.add(
        models.SalesRollupOutbox(
            event_type=OUTBOX_EVENT_ORDER_DELTA,
            order_id=order_id,
            order_created_at=created_at,
            sales_delta=float(sales_delta),
            order_count_delta=int(order_count_delta),
            product_id=None,
            price_delta=0.0,
        )
    )
    _mark_outbox_enqueued(db)
    return True


def _compute_order_total_under_write_lock(
    db: Session,
    order_id: int | None,
    fallback_total: float,
) -> float:
    """Re-read order total from current product prices on SQLite.

    PostgreSQL enforces row locks on `products` via `SELECT ... FOR UPDATE`
    before computing `order_total`, so its outbox order matches product price
    commit order. SQLite ignores `FOR UPDATE` and defers its write lock until
    the first DML statement; reading prices here (after the order/product DML
    has acquired SQLite's write lock) guarantees the recorded delta matches
    the exact product prices committed prior to this outbox event.
    """
    if order_id is None or db.get_bind().dialect.name != "sqlite":
        return float(fallback_total)
    has_pending_price_change = (
        db.scalar(
            select(models.SalesRollupOutbox.id)
            .where(models.SalesRollupOutbox.event_type == OUTBOX_EVENT_PRICE_CHANGE)
            .limit(1)
        )
        is not None
    )
    if not has_pending_price_change:
        return float(fallback_total)
    live_total = db.scalar(
        select(
            func.coalesce(
                func.sum(models.OrderItem.quantity * models.Product.price), 0.0
            )
        )
        .select_from(models.OrderItem)
        .join(models.Product, models.Product.id == models.OrderItem.product_id)
        .where(models.OrderItem.order_id == order_id)
    )
    return float(live_total or 0.0)


def enqueue_order_created(
    db: Session,
    order: models.Order,
    order_total: float,
    *,
    has_active_items: bool,
) -> bool:
    """Append an order-creation delta to the outbox in the active transaction."""
    if order.status == schemas.OrderStatus.CANCELLED.value or not has_active_items:
        return False
    resolved_total = _compute_order_total_under_write_lock(db, order.id, order_total)
    return enqueue_order_sales_delta(
        db,
        order_id=order.id,
        created_at=order.created_at,
        sales_delta=resolved_total,
        order_count_delta=1,
    )


def enqueue_order_status_transition(
    db: Session,
    order: models.Order,
    *,
    was_active: bool,
    is_active: bool,
    order_total: float,
    has_active_items: bool,
) -> bool:
    """Append an order status transition delta to the outbox in the active tx."""
    if was_active == is_active or not has_active_items:
        return False
    resolved_total = _compute_order_total_under_write_lock(db, order.id, order_total)
    if was_active and not is_active:
        return enqueue_order_sales_delta(
            db,
            order_id=order.id,
            created_at=order.created_at,
            sales_delta=-resolved_total,
            order_count_delta=-1,
        )
    return enqueue_order_sales_delta(
        db,
        order_id=order.id,
        created_at=order.created_at,
        sales_delta=resolved_total,
        order_count_delta=1,
    )


def enqueue_product_price_change(
    db: Session,
    *,
    product_id: int,
    old_price: float,
    new_price: float,
) -> bool:
    """Append a product price-change event to the outbox without scanning orders."""
    price_delta = float(new_price) - float(old_price)
    if price_delta == 0.0:
        return False
    db.add(
        models.SalesRollupOutbox(
            event_type=OUTBOX_EVENT_PRICE_CHANGE,
            order_id=None,
            order_created_at=None,
            sales_delta=0.0,
            order_count_delta=0,
            product_id=product_id,
            price_delta=price_delta,
        )
    )
    _mark_outbox_enqueued(db)
    return True


def has_pending_outbox_events(db: Session) -> bool:
    return db.scalar(select(models.SalesRollupOutbox.id).limit(1)) is not None


def _compute_product_daily_quantities(
    db: Session,
    *,
    product_id: int,
    after_event_id: int,
) -> list[tuple[Any, int]]:
    """Compute daily active quantities for a product at a specific outbox position.

    Uses a single snapshot-consistent SQL query combining current non-cancelled
    orders with the inverse of any subsequent (id > after_event_id) order_delta
    outbox events, ensuring exact totals even when creates, cancels, and price
    changes interleave before the worker drains.
    """
    dialect_name = db.get_bind().dialect.name
    active_day_col = bucket_expression(dialect_name, "daily").label("day_bucket")
    active_q = (
        select(
            active_day_col,
            func.coalesce(func.sum(models.OrderItem.quantity), 0).label("qty"),
        )
        .select_from(models.OrderItem)
        .join(models.Order, models.Order.id == models.OrderItem.order_id)
        .where(
            models.OrderItem.product_id == product_id,
            models.Order.status != schemas.OrderStatus.CANCELLED.value,
        )
        .group_by(active_day_col)
    )

    future_day_col = bucket_expression(dialect_name, "daily").label("day_bucket")
    future_q = (
        select(
            future_day_col,
            (
                -func.coalesce(
                    func.sum(
                        models.OrderItem.quantity
                        * models.SalesRollupOutbox.order_count_delta
                    ),
                    0,
                )
            ).label("qty"),
        )
        .select_from(models.SalesRollupOutbox)
        .join(
            models.OrderItem,
            models.OrderItem.order_id == models.SalesRollupOutbox.order_id,
        )
        .join(models.Order, models.Order.id == models.SalesRollupOutbox.order_id)
        .where(
            models.SalesRollupOutbox.id > after_event_id,
            models.SalesRollupOutbox.event_type == OUTBOX_EVENT_ORDER_DELTA,
            models.OrderItem.product_id == product_id,
        )
        .group_by(future_day_col)
    )

    combined = union_all(active_q, future_q).subquery()
    total_qty = func.coalesce(func.sum(combined.c.qty), 0)
    rows = db.execute(
        select(combined.c.day_bucket, total_qty)
        .group_by(combined.c.day_bucket)
        .having(total_qty != 0)
    ).all()
    return [(row[0], int(row[1] or 0)) for row in rows]


def _apply_coalesced_bucket_deltas(
    db: Session,
    bucket_deltas: dict[tuple[str, datetime], tuple[float, int]],
    *,
    batch_size: int = ROLLUP_UPSERT_BATCH_SIZE,
) -> None:
    """Upsert coalesced (sales_delta, count_delta) entries in deterministic order."""
    if batch_size <= 0:
        raise ValueError("batch_size must be positive")

    ordered_entries = sorted(
        (
            (report_type, bucket_start, float(sales_delta), int(count_delta))
            for (report_type, bucket_start), (
                sales_delta,
                count_delta,
            ) in bucket_deltas.items()
            if sales_delta != 0.0 or count_delta != 0
        ),
        key=lambda entry: (ROLLUP_TYPE_RANK[entry[0]], entry[1]),
    )
    if not ordered_entries:
        return

    dialect_name = db.get_bind().dialect.name
    if dialect_name in ("sqlite", "postgresql"):
        for start in range(0, len(ordered_entries), batch_size):
            chunk = ordered_entries[start : start + batch_size]
            params: dict[str, Any] = {}
            for idx, (
                report_type,
                bucket_start,
                sales_delta,
                count_delta,
            ) in enumerate(chunk):
                params[f"report_type_{idx}"] = report_type
                params[f"created_at_{idx}"] = bucket_start
                params[f"sales_delta_{idx}"] = sales_delta
                params[f"count_delta_{idx}"] = count_delta
            db.execute(_build_per_row_batch_upsert_sql(len(chunk)), params)
        return

    for report_type, bucket_start, sales_delta, count_delta in ordered_entries:
        _upsert_rollup_bucket_orm(
            db,
            report_type=report_type,
            bucket_start=bucket_start,
            sales_delta=sales_delta,
            order_count_delta=count_delta,
        )


def _process_outbox_batch_with_status(
    db: Session,
    *,
    batch_size: int = OUTBOX_BATCH_SIZE,
    non_blocking: bool = False,
) -> tuple[int, bool]:
    """Claim and apply up to `batch_size` outbox events in the active transaction.

    Returns `(processed_count, lock_acquired)`.
    """
    if batch_size <= 0:
        raise ValueError("batch_size must be positive")

    dialect_name = db.get_bind().dialect.name
    if dialect_name == "postgresql":
        if non_blocking:
            acquired = bool(
                db.scalar(
                    select(func.pg_try_advisory_xact_lock(ROLLUP_ADVISORY_LOCK_KEY))
                )
            )
            if not acquired:
                return 0, False
        else:
            db.execute(select(func.pg_advisory_xact_lock(ROLLUP_ADVISORY_LOCK_KEY)))

    claim_stmt = (
        select(models.SalesRollupOutbox)
        .order_by(models.SalesRollupOutbox.id.asc())
        .limit(batch_size)
    )
    if dialect_name == "postgresql":
        claim_stmt = claim_stmt.with_for_update(skip_locked=True)

    events = list(db.scalars(claim_stmt).all())
    if not events:
        return 0, True

    event_ids = [ev.id for ev in events]

    # Lazy backfill fallback for pre-seeded DBs that have active orders but no rollups
    if not is_sales_rollups_initialized(db) and not has_lifetime_rollup(db):
        pending_order_ids = {
            ev.order_id
            for ev in events
            if ev.event_type == OUTBOX_EVENT_ORDER_DELTA and ev.order_id is not None
        }
        if has_active_orders(db, exclude_order_ids=pending_order_ids):
            backfill_sales_reports(db)
            db.execute(
                delete(models.SalesRollupOutbox).where(
                    models.SalesRollupOutbox.id <= event_ids[-1]
                )
            )
            mark_sales_rollups_initialized(db.get_bind())
            return len(events), True

    bucket_deltas: dict[tuple[str, datetime], tuple[float, int]] = {}
    for ev in events:
        if ev.event_type == OUTBOX_EVENT_ORDER_DELTA:
            if ev.order_created_at is None:
                continue
            s_delta = float(ev.sales_delta)
            c_delta = int(ev.order_count_delta)
            if s_delta == 0.0 and c_delta == 0:
                continue
            for key in compute_bucket_starts(ev.order_created_at):
                prev_sales, prev_count = bucket_deltas.get(key, (0.0, 0))
                bucket_deltas[key] = (prev_sales + s_delta, prev_count + c_delta)
        elif ev.event_type == OUTBOX_EVENT_PRICE_CHANGE:
            if ev.product_id is None or ev.price_delta == 0.0:
                continue
            affected_days = _compute_product_daily_quantities(
                db,
                product_id=ev.product_id,
                after_event_id=ev.id,
            )
            for day_bucket, quantity in affected_days:
                if quantity == 0:
                    continue
                day_start = normalize_bucket_start(day_bucket)
                day_delta = float(quantity) * float(ev.price_delta)
                for key in compute_bucket_starts(day_start):
                    prev_sales, prev_count = bucket_deltas.get(key, (0.0, 0))
                    bucket_deltas[key] = (prev_sales + day_delta, prev_count)

    _apply_coalesced_bucket_deltas(db, bucket_deltas)
    db.execute(
        delete(models.SalesRollupOutbox).where(
            models.SalesRollupOutbox.id.in_(event_ids)
        )
    )
    return len(events), True


def process_outbox_batch(
    db: Session,
    *,
    batch_size: int = OUTBOX_BATCH_SIZE,
    non_blocking: bool = False,
) -> int:
    """Claim and apply up to `batch_size` outbox events in the active transaction."""
    processed, _acquired = _process_outbox_batch_with_status(
        db,
        batch_size=batch_size,
        non_blocking=non_blocking,
    )
    return processed


def drain_sales_rollup_outbox(
    db: Session,
    *,
    batch_size: int = OUTBOX_BATCH_SIZE,
    max_batches: int | None = None,
    non_blocking: bool = False,
    commit_each_batch: bool = True,
    notify_on_incomplete: bool = False,
) -> int:
    """Drain pending outbox events until empty or `max_batches` is reached."""
    bind = db.get_bind()
    dialect_name = bind.dialect.name
    is_sqlite = dialect_name == "sqlite"
    if is_sqlite and _is_sqlite_outbox_clean(bind):
        return 0

    observed_gen = _get_sqlite_outbox_generation(bind) if is_sqlite else 0
    if not has_pending_outbox_events(db):
        if is_sqlite:
            _mark_sqlite_outbox_clean_if_unchanged(bind, observed_gen)
        return 0

    sqlite_lock = _get_sqlite_drain_lock(bind) if is_sqlite else None

    total_processed = 0
    batches = 0
    lock_busy = False
    hit_batch_cap = False
    drained_completely = False
    while max_batches is None or batches < max_batches:
        if sqlite_lock is not None:
            if non_blocking:
                if not sqlite_lock.acquire(blocking=False):
                    lock_busy = True
                    break
            else:
                sqlite_lock.acquire()
        try:
            if is_sqlite:
                observed_gen = _get_sqlite_outbox_generation(bind)
            processed, acquired = _process_outbox_batch_with_status(
                db,
                batch_size=batch_size,
                non_blocking=non_blocking,
            )
            if processed > 0 and commit_each_batch:
                db.commit()
        except Exception:
            if commit_each_batch:
                db.rollback()
            raise
        finally:
            if sqlite_lock is not None:
                sqlite_lock.release()

        if not acquired:
            lock_busy = True
            break
        if processed == 0:
            drained_completely = True
            break
        total_processed += processed
        batches += 1
        if processed < batch_size:
            drained_completely = True
            break
        if max_batches is not None and batches >= max_batches:
            hit_batch_cap = True
            break

    if is_sqlite and drained_completely and commit_each_batch:
        _mark_sqlite_outbox_clean_if_unchanged(bind, observed_gen)

    if notify_on_incomplete and (lock_busy or hit_batch_cap):
        notify_rollup_worker()

    return total_processed


def catch_up_sales_rollup_outbox_for_read(
    db: Session,
    *,
    batch_size: int = OUTBOX_BATCH_SIZE,
) -> int:
    """Bounded, non-blocking outbox catch-up for analytics read endpoints."""
    return drain_sales_rollup_outbox(
        db,
        batch_size=batch_size,
        max_batches=1,
        non_blocking=True,
        notify_on_incomplete=True,
    )


def flush_sales_rollup_outbox(
    session_factory: Callable[[], Session] | None = None,
    *,
    app: FastAPI | None = None,
    batch_size: int = OUTBOX_BATCH_SIZE,
) -> int:
    """Synchronously drain all pending outbox events using a short-lived session."""
    if session_factory is not None:
        db = session_factory()
        try:
            return drain_sales_rollup_outbox(db, batch_size=batch_size)
        finally:
            db.close()

    with database.session_scope(app=app) as db:
        return drain_sales_rollup_outbox(db, batch_size=batch_size)


@dataclass
class _LoopRollupWorkerState:
    app: FastAPI | None = None
    wake_event: asyncio.Event = field(default_factory=asyncio.Event)
    stop_event: asyncio.Event = field(default_factory=asyncio.Event)
    worker_task: asyncio.Task[None] | None = None


_LOOP_WORKER_STATES_LOCK = Lock()
_loop_worker_states: WeakKeyDictionary[
    asyncio.AbstractEventLoop, _LoopRollupWorkerState
] = WeakKeyDictionary()


def _drain_outbox_background_step(app: FastAPI | None) -> int:
    with database.session_scope(app=app) as db:
        return drain_sales_rollup_outbox(db, non_blocking=True)


async def _rollup_worker_loop(state: _LoopRollupWorkerState) -> None:
    while not state.stop_event.is_set():
        woke_by_event = True
        try:
            await asyncio.wait_for(
                state.wake_event.wait(),
                timeout=ROLLUP_WORKER_POLL_INTERVAL_SECONDS,
            )
        except TimeoutError:
            woke_by_event = False
        state.wake_event.clear()
        if state.stop_event.is_set():
            break
        if woke_by_event and ROLLUP_WORKER_COALESCE_DELAY_SECONDS > 0:
            try:
                await asyncio.wait_for(
                    state.stop_event.wait(),
                    timeout=ROLLUP_WORKER_COALESCE_DELAY_SECONDS,
                )
                break
            except TimeoutError:
                pass
            state.wake_event.clear()
        try:
            await asyncio.to_thread(_drain_outbox_background_step, state.app)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Unexpected error draining sales rollup outbox")


def notify_rollup_worker() -> None:
    """Wake the background rollup worker on the active event loop, if running.

    Safe to call from both the asyncio event loop thread and synchronous
    worker threads (such as FastAPI sync route handlers).
    """
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        with _LOOP_WORKER_STATES_LOCK:
            targets = list(_loop_worker_states.items())
        for target_loop, target_state in targets:
            if not target_loop.is_closed() and not target_state.stop_event.is_set():
                with contextlib.suppress(RuntimeError):
                    target_loop.call_soon_threadsafe(target_state.wake_event.set)
        return
    with _LOOP_WORKER_STATES_LOCK:
        state = _loop_worker_states.get(loop)
    if state is not None:
        state.wake_event.set()


async def start_rollup_worker(app: FastAPI | None = None) -> None:
    loop = asyncio.get_running_loop()
    with _LOOP_WORKER_STATES_LOCK:
        state = _loop_worker_states.get(loop)
        if state is None:
            state = _LoopRollupWorkerState(app=app)
            _loop_worker_states[loop] = state
        else:
            state.app = app
            state.stop_event.clear()

    if state.worker_task is None or state.worker_task.done():
        state.worker_task = loop.create_task(
            _rollup_worker_loop(state),
            name="sales-rollup-outbox-worker",
        )


async def stop_rollup_worker() -> None:
    loop = asyncio.get_running_loop()
    with _LOOP_WORKER_STATES_LOCK:
        state = _loop_worker_states.pop(loop, None)
    app_ref = state.app if state is not None else None
    if state is not None:
        state.stop_event.set()
        state.wake_event.set()
        if state.worker_task is not None and not state.worker_task.done():
            state.worker_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await state.worker_task
    try:
        await asyncio.to_thread(flush_sales_rollup_outbox, app=app_ref)
    except Exception:
        logger.exception("Failed final sales rollup outbox flush during shutdown")


async def flush_rollup_worker(
    timeout: float | None = 5.0,
    *,
    app: FastAPI | None = None,
) -> int:
    """Async helper to deterministically drain all pending outbox events."""
    resolved_app = app
    if resolved_app is None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        if loop is not None:
            with _LOOP_WORKER_STATES_LOCK:
                state = _loop_worker_states.get(loop)
            if state is not None:
                resolved_app = state.app

    coro = asyncio.to_thread(flush_sales_rollup_outbox, app=resolved_app)
    if timeout is None:
        return await coro
    return await asyncio.wait_for(coro, timeout=timeout)
