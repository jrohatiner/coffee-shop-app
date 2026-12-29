from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app import auth, models, sales_rollups, schemas
from app.database import get_db

router = APIRouter()


@router.get("/summary", response_model=schemas.DashboardSummaryOut)
def summary(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[models.User, Depends(auth.get_current_user)],
) -> schemas.DashboardSummaryOut:
    if not current_user.is_manager:
        raise HTTPException(403, "Only managers can view dashboard summary")
    sales_rollups.catch_up_sales_rollup_outbox_for_read(db)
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
    recent_rows = db.execute(
        select(
            models.Order.id,
            models.Order.status,
            models.Order.created_at,
            total_price_subquery.label("total_price"),
        )
        .order_by(models.Order.created_at.desc(), models.Order.id.desc())
        .limit(10)
    ).all()
    recent_orders = [schemas.OrderSummaryOut.model_validate(row) for row in recent_rows]
    return schemas.DashboardSummaryOut(
        totalSales=total_sales, recentOrders=recent_orders
    )
