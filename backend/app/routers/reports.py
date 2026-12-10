import re
from datetime import UTC, date, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy import func, select
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from app import auth, models, schemas
from app.database import get_db

router = APIRouter()

DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100
MAX_LEGACY_OFFSET = 1000
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

_REPORT_TYPE_ID_OFFSET: dict[str, int] = {
    "daily": 100_000_000,
    "weekly": 200_000_000,
    "monthly": 300_000_000,
}

_POSTGRES_TRUNC_UNIT: dict[str, str] = {
    "daily": "day",
    "weekly": "week",
    "monthly": "month",
}

DbSession = Annotated[Session, Depends(get_db)]
CurrentUser = Annotated[models.User, Depends(auth.get_current_user)]
LimitQuery = Annotated[
    int,
    Query(
        ge=1,
        le=MAX_PAGE_SIZE,
        description=f"Maximum number of reports to return (1..{MAX_PAGE_SIZE})",
    ),
]
OffsetQuery = Annotated[
    int,
    Query(
        ge=0,
        le=MAX_LEGACY_OFFSET,
        description=(
            f"Legacy offset (0..{MAX_LEGACY_OFFSET}); prefer before_date cursor"
        ),
    ),
]
BeforeDateQuery = Annotated[
    str | None,
    Query(
        description=(
            "Exclusive upper bound date (YYYY-MM-DD) from X-Next-Cursor "
            "to fetch older report buckets"
        ),
    ),
]


def _parse_before_date(before_date: str) -> datetime:
    if not _ISO_DATE_RE.fullmatch(before_date):
        raise HTTPException(
            status_code=400,
            detail="Invalid before_date; expected YYYY-MM-DD",
        )
    try:
        parsed = date.fromisoformat(before_date)
    except ValueError:
        raise HTTPException(
            status_code=400,
            detail="Invalid before_date; expected YYYY-MM-DD",
        ) from None
    return datetime(parsed.year, parsed.month, parsed.day, tzinfo=UTC)


def _bucket_expression(dialect_name: str, report_type: str) -> ColumnElement[Any]:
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


def _normalize_bucket_start(bucket: Any) -> datetime:
    if isinstance(bucket, datetime):
        if bucket.tzinfo is None:
            return bucket.replace(tzinfo=UTC)
        return bucket.astimezone(UTC)
    if isinstance(bucket, date):
        return datetime(bucket.year, bucket.month, bucket.day, tzinfo=UTC)
    parsed = date.fromisoformat(str(bucket)[:10])
    return datetime(parsed.year, parsed.month, parsed.day, tzinfo=UTC)


def _bucket_report_id(report_type: str, bucket_start: datetime) -> int:
    offset = _REPORT_TYPE_ID_OFFSET.get(report_type, 0)
    return offset + int(bucket_start.strftime("%Y%m%d"))


def _list_reports_by_type(
    db: Session,
    response: Response,
    report_type: str,
    limit: int,
    offset: int,
    before_date: str | None = None,
) -> list[schemas.SalesReportOut]:
    if before_date is not None and offset > 0:
        raise HTTPException(
            status_code=400,
            detail="Cannot combine 'before_date' with non-zero 'offset'",
        )

    before_bucket_start = (
        _parse_before_date(before_date) if before_date is not None else None
    )

    dialect_name = db.get_bind().dialect.name
    bucket_col = _bucket_expression(dialect_name, report_type).label("bucket")
    total_col = func.sum(models.OrderItem.quantity * models.Product.price).label(
        "total_sales"
    )
    stmt = (
        select(bucket_col, total_col)
        .select_from(models.Order)
        .join(models.OrderItem, models.OrderItem.order_id == models.Order.id)
        .join(models.Product, models.Product.id == models.OrderItem.product_id)
        .where(models.Order.status != schemas.OrderStatus.CANCELLED.value)
    )
    if before_bucket_start is not None:
        stmt = stmt.where(models.Order.created_at < before_bucket_start)

    stmt = stmt.group_by(bucket_col).order_by(bucket_col.desc())
    if before_bucket_start is None and offset > 0:
        stmt = stmt.offset(offset)

    rows = db.execute(stmt.limit(limit + 1)).all()
    has_more = len(rows) > limit
    response.headers["X-Has-More"] = "true" if has_more else "false"

    reports: list[schemas.SalesReportOut] = []
    for bucket_value, total_value in rows[:limit]:
        bucket_start = _normalize_bucket_start(bucket_value)
        reports.append(
            schemas.SalesReportOut(
                id=_bucket_report_id(report_type, bucket_start),
                report_type=report_type,
                total_sales=round(float(total_value or 0.0), 2),
                created_at=bucket_start,
            )
        )
    if has_more and reports:
        response.headers["X-Next-Cursor"] = reports[-1].created_at.date().isoformat()
    return reports


@router.get("/daily", response_model=list[schemas.SalesReportOut])
def daily(
    response: Response,
    db: DbSession,
    current_user: CurrentUser,
    limit: LimitQuery = DEFAULT_PAGE_SIZE,
    offset: OffsetQuery = 0,
    before_date: BeforeDateQuery = None,
) -> list[schemas.SalesReportOut]:
    if not current_user.is_manager:
        raise HTTPException(403, "Only managers can view sales reports")
    return _list_reports_by_type(
        db=db,
        response=response,
        report_type="daily",
        limit=limit,
        offset=offset,
        before_date=before_date,
    )


@router.get("/weekly", response_model=list[schemas.SalesReportOut])
def weekly(
    response: Response,
    db: DbSession,
    current_user: CurrentUser,
    limit: LimitQuery = DEFAULT_PAGE_SIZE,
    offset: OffsetQuery = 0,
    before_date: BeforeDateQuery = None,
) -> list[schemas.SalesReportOut]:
    if not current_user.is_manager:
        raise HTTPException(403, "Only managers can view sales reports")
    return _list_reports_by_type(
        db=db,
        response=response,
        report_type="weekly",
        limit=limit,
        offset=offset,
        before_date=before_date,
    )


@router.get("/monthly", response_model=list[schemas.SalesReportOut])
def monthly(
    response: Response,
    db: DbSession,
    current_user: CurrentUser,
    limit: LimitQuery = DEFAULT_PAGE_SIZE,
    offset: OffsetQuery = 0,
    before_date: BeforeDateQuery = None,
) -> list[schemas.SalesReportOut]:
    if not current_user.is_manager:
        raise HTTPException(403, "Only managers can view sales reports")
    return _list_reports_by_type(
        db=db,
        response=response,
        report_type="monthly",
        limit=limit,
        offset=offset,
        before_date=before_date,
    )
