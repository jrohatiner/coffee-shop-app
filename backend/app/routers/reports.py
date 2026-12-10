import re
from datetime import UTC, date, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy import select
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from app import auth, models, sales_rollups, schemas
from app.database import get_db

router = APIRouter()

DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100
MAX_LEGACY_OFFSET = 1000
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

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
    return sales_rollups.bucket_expression(dialect_name, report_type)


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

    query = select(models.SalesReport).where(
        models.SalesReport.report_type == report_type,
        models.SalesReport.active_order_count > 0,
    )
    if before_bucket_start is not None:
        query = query.where(models.SalesReport.created_at < before_bucket_start)

    query = query.order_by(models.SalesReport.created_at.desc())
    if before_bucket_start is None and offset > 0:
        query = query.offset(offset)
    query = query.limit(limit + 1)

    rows = list(db.scalars(query).all())
    if not rows and sales_rollups.ensure_rollups_initialized_for_read(db):
        rows = list(db.scalars(query).all())

    has_more = len(rows) > limit
    response.headers["X-Has-More"] = "true" if has_more else "false"

    reports = [
        schemas.SalesReportOut(
            id=row.id,
            report_type=row.report_type,
            total_sales=round(float(row.total_sales or 0.0), 2),
            created_at=row.created_at,
        )
        for row in rows[:limit]
    ]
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
