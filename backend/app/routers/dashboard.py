from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app import auth, models, schemas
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
        select(
            func.coalesce(
                func.sum(models.OrderItem.quantity * models.Product.price),
                0.0,
            )
        )
        .select_from(models.Order)
        .join(models.OrderItem, models.OrderItem.order_id == models.Order.id)
        .join(models.Product, models.Product.id == models.OrderItem.product_id)
        .where(models.Order.status != schemas.OrderStatus.CANCELLED.value)
    )
    total_sales = round(float(raw_total or 0.0), 2)
    recent = list(
        db.scalars(
            select(models.Order).order_by(models.Order.created_at.desc()).limit(10)
        ).all()
    )
    return {"totalSales": total_sales, "recentOrders": recent}
