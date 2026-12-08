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
        description="Number of reports to skip (must be >= 0)",
    ),
]


def _bucket_expression(dialect_name: str, report_type: str) -> ColumnElement[Any]:
    return sales_rollups.bucket_expression(dialect_name, report_type)


def _list_reports_by_type(
    db: Session,
    response: Response,
    report_type: str,
    limit: int,
    offset: int,
) -> list[schemas.SalesReportOut]:
    query = (
        select(models.SalesReport)
        .where(
            models.SalesReport.report_type == report_type,
            models.SalesReport.active_order_count > 0,
        )
        .order_by(models.SalesReport.created_at.desc())
        .offset(offset)
        .limit(limit + 1)
    )
    rows = list(db.scalars(query).all())
    if not rows and sales_rollups.ensure_rollups_initialized_for_read(db):
        rows = list(db.scalars(query).all())

    has_more = len(rows) > limit
    response.headers["X-Has-More"] = "true" if has_more else "false"

    return [
        schemas.SalesReportOut(
            id=row.id,
            report_type=row.report_type,
            total_sales=round(float(row.total_sales or 0.0), 2),
            created_at=row.created_at,
        )
        for row in rows[:limit]
    ]


@router.get("/daily", response_model=list[schemas.SalesReportOut])
def daily(
    response: Response,
    db: DbSession,
    current_user: CurrentUser,
    limit: LimitQuery = DEFAULT_PAGE_SIZE,
    offset: OffsetQuery = 0,
) -> list[schemas.SalesReportOut]:
    if not current_user.is_manager:
        raise HTTPException(403, "Only managers can view sales reports")
    return _list_reports_by_type(
        db=db,
        response=response,
        report_type="daily",
        limit=limit,
        offset=offset,
    )


@router.get("/weekly", response_model=list[schemas.SalesReportOut])
def weekly(
    response: Response,
    db: DbSession,
    current_user: CurrentUser,
    limit: LimitQuery = DEFAULT_PAGE_SIZE,
    offset: OffsetQuery = 0,
) -> list[schemas.SalesReportOut]:
    if not current_user.is_manager:
        raise HTTPException(403, "Only managers can view sales reports")
    return _list_reports_by_type(
        db=db,
        response=response,
        report_type="weekly",
        limit=limit,
        offset=offset,
    )


@router.get("/monthly", response_model=list[schemas.SalesReportOut])
def monthly(
    response: Response,
    db: DbSession,
    current_user: CurrentUser,
    limit: LimitQuery = DEFAULT_PAGE_SIZE,
    offset: OffsetQuery = 0,
) -> list[schemas.SalesReportOut]:
    if not current_user.is_manager:
        raise HTTPException(403, "Only managers can view sales reports")
    return _list_reports_by_type(
        db=db,
        response=response,
        report_type="monthly",
        limit=limit,
        offset=offset,
    )
