from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from threading import Lock
from typing import Any
from weakref import WeakSet

from sqlalchemy import bindparam, delete, event, func, inspect, select, text
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement, TextClause

from app import models, schemas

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

_POSTGRES_TRUNC_UNIT: dict[str, str] = {
    "daily": "day",
    "weekly": "week",
    "monthly": "month",
}

_INITIALIZED_ENGINES_LOCK = Lock()
_INITIALIZED_ENGINES: WeakSet[Engine] = WeakSet()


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


@event.listens_for(models.SalesReport.__table__, "after_drop")
def _on_sales_reports_table_dropped(
    _target: Any, connection: Connection, **_kw: Any
) -> None:
    reset_sales_rollups_initialized(connection)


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


_BATCH_UPSERT_ROLLUP_SQL = _build_uniform_batch_upsert_sql(4)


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


def has_active_orders(db: Session, *, exclude_order_id: int | None = None) -> bool:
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
) -> None:
    """Apply revenue-only deltas across multiple buckets in deterministic lock order."""
    ordered_updates = [
        (report_type, bucket_start, float(bucket_deltas[(report_type, bucket_start)]))
        for report_type, bucket_start in sorted(
            bucket_deltas.keys(),
            key=lambda key: (ROLLUP_TYPE_RANK[key[0]], key[1]),
        )
        if bucket_deltas[(report_type, bucket_start)] != 0.0
    ]
    if not ordered_updates:
        return

    dialect_name = db.get_bind().dialect.name
    if dialect_name in ("sqlite", "postgresql"):
        for start in range(0, len(ordered_updates), ROLLUP_UPSERT_BATCH_SIZE):
            chunk = ordered_updates[start : start + ROLLUP_UPSERT_BATCH_SIZE]
            stmt = _build_per_row_batch_upsert_sql(len(chunk))
            params: dict[str, Any] = {}
            for idx, (report_type, bucket_start, delta) in enumerate(chunk):
                params[f"report_type_{idx}"] = report_type
                params[f"created_at_{idx}"] = bucket_start
                params[f"sales_delta_{idx}"] = delta
                params[f"count_delta_{idx}"] = 0
            db.execute(stmt, params)
        return

    for report_type, bucket_start, delta in ordered_updates:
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

    affected_rows = db.execute(
        select(models.Order.created_at, models.OrderItem.quantity)
        .select_from(models.OrderItem)
        .join(models.Order, models.Order.id == models.OrderItem.order_id)
        .where(
            models.OrderItem.product_id == product_id,
            models.Order.status != schemas.OrderStatus.CANCELLED.value,
        )
    ).all()
    if not affected_rows:
        return

    bucket_deltas: dict[tuple[str, datetime], float] = {}
    for order_created_at, quantity in affected_rows:
        item_delta = float(quantity) * price_delta
        for key in compute_bucket_starts(order_created_at):
            bucket_deltas[key] = bucket_deltas.get(key, 0.0) + item_delta

    apply_multi_bucket_sales_deltas(db, bucket_deltas)


def ensure_sales_rollup_schema(conn: Connection) -> None:
    """Ensure legacy sales_reports tables have active_order_count and a unique index."""
    inspector = inspect(conn)
    if "sales_reports" not in inspector.get_table_names():
        return

    existing_columns = {col["name"] for col in inspector.get_columns("sales_reports")}
    if "active_order_count" not in existing_columns:
        conn.execute(
            text(
                "ALTER TABLE sales_reports "
                "ADD COLUMN active_order_count INTEGER NOT NULL DEFAULT 0"
            )
        )

    existing_indexes = {
        idx["name"]: idx
        for idx in inspector.get_indexes("sales_reports")
        if idx.get("name") is not None
    }
    target_idx = existing_indexes.get("ix_sales_reports_report_type_created_at")
    if target_idx is not None and not target_idx.get("unique"):
        conn.execute(text("DELETE FROM sales_reports"))
        conn.execute(text("DROP INDEX ix_sales_reports_report_type_created_at"))
        conn.execute(
            text(
                "CREATE UNIQUE INDEX ix_sales_reports_report_type_created_at "
                "ON sales_reports (report_type, created_at)"
            )
        )


def backfill_sales_reports(db: Session, *, force: bool = False) -> bool:
    """Idempotently populate sales_reports from existing non-cancelled orders."""
    live_row = db.execute(
        select(
            func.count(func.distinct(models.Order.id)),
            func.coalesce(
                func.sum(models.OrderItem.quantity * models.Product.price), 0.0
            ),
        )
        .select_from(models.Order)
        .join(models.OrderItem, models.OrderItem.order_id == models.Order.id)
        .join(models.Product, models.Product.id == models.OrderItem.product_id)
        .where(models.Order.status != schemas.OrderStatus.CANCELLED.value)
    ).one()
    live_order_count = int(live_row[0] or 0)
    live_total = float(live_row[1] or 0.0)

    if not force:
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
        return True

    dialect_name = db.get_bind().dialect.name
    rollup_rows: list[models.SalesReport] = []

    for report_type in PERIOD_REPORT_TYPES:
        bucket_col = bucket_expression(dialect_name, report_type).label("bucket")
        rows = db.execute(
            select(
                bucket_col,
                func.coalesce(
                    func.sum(models.OrderItem.quantity * models.Product.price), 0.0
                ),
                func.count(func.distinct(models.Order.id)),
            )
            .select_from(models.Order)
            .join(models.OrderItem, models.OrderItem.order_id == models.Order.id)
            .join(models.Product, models.Product.id == models.OrderItem.product_id)
            .where(models.Order.status != schemas.OrderStatus.CANCELLED.value)
            .group_by(bucket_col)
        ).all()
        for bucket_value, total_value, order_count in rows:
            rollup_rows.append(
                models.SalesReport(
                    report_type=report_type,
                    created_at=normalize_bucket_start(bucket_value),
                    total_sales=float(total_value or 0.0),
                    active_order_count=int(order_count or 0),
                )
            )

    rollup_rows.append(
        models.SalesReport(
            report_type=LIFETIME_REPORT_TYPE,
            created_at=LIFETIME_BUCKET_START,
            total_sales=live_total,
            active_order_count=live_order_count,
        )
    )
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


def ensure_sales_rollups(bind_engine: Engine | Connection) -> None:
    """Run rollup schema checks and idempotent backfill on startup."""

    def _run_on_conn(conn: Connection) -> None:
        ensure_sales_rollup_schema(conn)
        with Session(bind=conn, autoflush=False, expire_on_commit=False) as db:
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
