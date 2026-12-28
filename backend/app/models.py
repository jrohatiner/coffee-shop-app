from __future__ import annotations

from datetime import UTC, datetime

from sqlalchemy import (
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    TypeDecorator,
)
from sqlalchemy.engine import Dialect
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .database import Base as Base


def _utc_now() -> datetime:
    return datetime.now(UTC)


class _UTCDateTime(TypeDecorator[datetime]):
    """Persist datetimes as UTC in DateTime columns and load them as UTC-aware."""

    impl = DateTime
    cache_ok = True

    def process_bind_param(
        self, value: datetime | None, dialect: Dialect
    ) -> datetime | None:
        if value is not None and value.tzinfo is not None:
            return value.astimezone(UTC).replace(tzinfo=None)
        return value

    def process_result_value(
        self, value: datetime | None, dialect: Dialect
    ) -> datetime | None:
        if value is not None and value.tzinfo is None:
            return value.replace(tzinfo=UTC)
        return value


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    username: Mapped[str] = mapped_column(String, unique=True, index=True)
    hashed_password: Mapped[str] = mapped_column(String)
    is_manager: Mapped[bool] = mapped_column(Boolean, default=False)


class Product(Base):
    __tablename__ = "products"
    __table_args__ = (Index("ix_products_name_id", "name", "id"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    name: Mapped[str] = mapped_column(String, unique=True, index=True)
    price: Mapped[float] = mapped_column(Float)
    stock: Mapped[int] = mapped_column(Integer)


class Order(Base):
    __tablename__ = "orders"
    __table_args__ = (
        Index("ix_orders_created_at_id", "created_at", "id"),
        Index("ix_orders_status_created_at", "status", "created_at"),
        Index("ix_orders_status_created_at_id", "status", "created_at", "id"),
        Index("ix_orders_user_id_created_at_id", "user_id", "created_at", "id"),
        Index(
            "ix_orders_user_id_status_created_at_id",
            "user_id",
            "status",
            "created_at",
            "id",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    user_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id"), index=True, nullable=True
    )
    status: Mapped[str] = mapped_column(String, default="pending")
    created_at: Mapped[datetime] = mapped_column(
        _UTCDateTime, default=_utc_now, index=True
    )
    user: Mapped[User | None] = relationship("User")
    items: Mapped[list[OrderItem]] = relationship(
        "OrderItem", back_populates="order", cascade="all, delete-orphan"
    )


class OrderItem(Base):
    __tablename__ = "order_items"
    __table_args__ = (
        Index(
            "ix_order_items_order_id_product_id_quantity",
            "order_id",
            "product_id",
            "quantity",
        ),
        Index(
            "ix_order_items_product_id_order_id_quantity",
            "product_id",
            "order_id",
            "quantity",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    order_id: Mapped[int] = mapped_column(Integer, ForeignKey("orders.id"))
    product_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("products.id", ondelete="SET NULL"),
        index=True,
        nullable=True,
    )
    quantity: Mapped[int] = mapped_column(Integer)
    order: Mapped[Order] = relationship("Order", back_populates="items")
    product: Mapped[Product | None] = relationship("Product")


class SalesReport(Base):
    __tablename__ = "sales_reports"
    __table_args__ = (
        Index(
            "ix_sales_reports_report_type_created_at",
            "report_type",
            "created_at",
            unique=True,
        ),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    report_type: Mapped[str] = mapped_column(String)  # daily/weekly/monthly/lifetime
    total_sales: Mapped[float] = mapped_column(Float)
    active_order_count: Mapped[int] = mapped_column(
        Integer, default=0, server_default="0", nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(_UTCDateTime, default=_utc_now)


class SalesRollupOutbox(Base):
    __tablename__ = "sales_rollup_outbox"
    __table_args__ = (
        Index("ix_sales_rollup_outbox_event_type_id", "event_type", "id"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_type: Mapped[str] = mapped_column(String, nullable=False)
    order_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    order_created_at: Mapped[datetime | None] = mapped_column(
        _UTCDateTime, nullable=True
    )
    sales_delta: Mapped[float] = mapped_column(
        Float, default=0.0, server_default="0.0", nullable=False
    )
    order_count_delta: Mapped[int] = mapped_column(
        Integer, default=0, server_default="0", nullable=False
    )
    product_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    price_delta: Mapped[float] = mapped_column(
        Float, default=0.0, server_default="0.0", nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        _UTCDateTime, default=_utc_now, nullable=False
    )
