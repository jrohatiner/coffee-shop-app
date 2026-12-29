from datetime import datetime
from enum import StrEnum

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy.engine import Row

_ORDER_SUMMARY_FIELDS_3 = ("id", "status", "created_at")
_ORDER_SUMMARY_FIELDS_4 = ("id", "status", "created_at", "total_price")


def _normalize_total_price(value: object) -> float:
    if value is None:
        return 0.0
    if isinstance(value, (int, float)):
        return round(float(value), 2)
    return round(float(str(value)), 2)


# ---------- Users ----------
class UserBase(BaseModel):
    username: str
    is_manager: bool | None = False


class UserCreate(UserBase):
    password: str


class UserOut(UserBase):
    id: int
    model_config = ConfigDict(from_attributes=True)


# ---------- Products ----------
class ProductBase(BaseModel):
    name: str = Field(min_length=1)
    price: float = Field(ge=0)
    stock: int = Field(ge=0)


class ProductCreate(ProductBase):
    pass


class ProductOut(ProductBase):
    id: int
    model_config = ConfigDict(from_attributes=True)


class StockDeltaOut(BaseModel):
    updated: list[ProductOut] = []
    deleted_ids: list[int] = []


# ---------- Orders ----------
class OrderStatus(StrEnum):
    PENDING = "pending"
    IN_PROGRESS = "in_progress"
    COMPLETED = "completed"
    CANCELLED = "cancelled"


CREATABLE_ORDER_STATUSES = {
    OrderStatus.PENDING.value,
    OrderStatus.IN_PROGRESS.value,
    OrderStatus.COMPLETED.value,
}


class OrderItemBase(BaseModel):
    product_id: int
    quantity: int = Field(ge=1)


class OrderItemCreate(OrderItemBase):
    pass


# Order creation no longer requires user_id; we take it from token
class OrderCreate(BaseModel):
    status: str | None = OrderStatus.PENDING.value
    items: list[OrderItemCreate]

    @field_validator("status")
    @classmethod
    def validate_initial_status(cls, value: str | None) -> str:
        if value is None:
            return OrderStatus.PENDING.value
        if value not in CREATABLE_ORDER_STATUSES:
            raise ValueError(
                "Initial order status must be one of: pending, in_progress, completed"
            )
        return value


class OrderItemOut(OrderItemBase):
    id: int
    product: ProductOut
    subtotal: float = 0.0
    model_config = ConfigDict(from_attributes=True)

    @model_validator(mode="after")
    def compute_subtotal(self) -> "OrderItemOut":
        if self.product is not None:
            self.subtotal = round(float(self.product.price) * self.quantity, 2)
        else:
            self.subtotal = 0.0
        return self


class OrderBase(BaseModel):
    status: str | None = "pending"


class OrderSummaryOut(BaseModel):
    id: int
    status: str | None = "pending"
    created_at: datetime
    total_price: float = 0.0
    model_config = ConfigDict(from_attributes=True)

    @model_validator(mode="before")
    @classmethod
    def coerce_row_and_total_price(cls, value: object) -> object:
        if isinstance(value, Row):
            fields = value._fields
            if fields == _ORDER_SUMMARY_FIELDS_3:
                return {
                    "id": value[0],
                    "status": value[1],
                    "created_at": value[2],
                    "total_price": 0.0,
                }
            if fields == _ORDER_SUMMARY_FIELDS_4:
                return {
                    "id": value[0],
                    "status": value[1],
                    "created_at": value[2],
                    "total_price": _normalize_total_price(value[3]),
                }
            data = dict(value._mapping)
            if "total_price" in data:
                data["total_price"] = _normalize_total_price(data["total_price"])
            return data
        if isinstance(value, dict):
            if "total_price" in value:
                return {
                    **value,
                    "total_price": _normalize_total_price(value["total_price"]),
                }
            return value
        if not isinstance(value, cls) and hasattr(value, "total_price"):
            missing = object()
            obj_id = getattr(value, "id", missing)
            created_at = getattr(value, "created_at", missing)
            if obj_id is not missing and created_at is not missing:
                return {
                    "id": obj_id,
                    "status": getattr(value, "status", "pending"),
                    "created_at": created_at,
                    "total_price": _normalize_total_price(
                        getattr(value, "total_price", 0.0)
                    ),
                }
        return value


class OrderOut(OrderBase):
    id: int
    user_id: int | None = None
    created_at: datetime
    items: list[OrderItemOut]
    total_price: float = 0.0
    model_config = ConfigDict(from_attributes=True)

    @model_validator(mode="after")
    def compute_total_price(self) -> "OrderOut":
        self.total_price = round(sum(item.subtotal for item in self.items), 2)
        return self


# ---------- Dashboard ----------
class DashboardSummaryOut(BaseModel):
    totalSales: float
    recentOrders: list[OrderSummaryOut]
    model_config = ConfigDict(from_attributes=True)


# ---------- Reports ----------
class SalesReportOut(BaseModel):
    id: int
    report_type: str
    total_sales: float
    created_at: datetime
    model_config = ConfigDict(from_attributes=True)


# ---------- Auth ----------
class Token(BaseModel):
    access_token: str
    token_type: str


class TokenData(BaseModel):
    username: str | None = None
    user_id: int | None = None
    is_manager: bool | None = None
