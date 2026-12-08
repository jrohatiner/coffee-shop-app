from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import auth, models, sales_rollups
from app.database import get_db

router = APIRouter()


@router.get("/summary", response_model=None)
def summary(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[models.User, Depends(auth.get_current_user)],
) -> dict[str, Any]:
    if not current_user.is_manager:
        raise HTTPException(403, "Only managers can view dashboard summary")
    raw_total = db.scalar(
        select(models.SalesReport.total_sales).where(
            models.SalesReport.report_type == sales_rollups.LIFETIME_REPORT_TYPE,
            models.SalesReport.created_at == sales_rollups.LIFETIME_BUCKET_START,
        )
    )
    if raw_total is None and sales_rollups.ensure_rollups_initialized_for_read(db):
        raw_total = db.scalar(
            select(models.SalesReport.total_sales).where(
                models.SalesReport.report_type == sales_rollups.LIFETIME_REPORT_TYPE,
                models.SalesReport.created_at == sales_rollups.LIFETIME_BUCKET_START,
            )
        )
    total_sales = round(float(raw_total or 0.0), 2)
    recent = list(
        db.scalars(
            select(models.Order).order_by(models.Order.created_at.desc()).limit(10)
        ).all()
    )
    return {"totalSales": total_sales, "recentOrders": recent}
