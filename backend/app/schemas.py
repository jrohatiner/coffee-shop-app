from datetime import datetime
from enum import StrEnum

from pydantic import BaseModel, ConfigDict, Field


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


class OrderItemBase(BaseModel):
    product_id: int
    quantity: int = Field(ge=1)


class OrderItemCreate(OrderItemBase):
    pass


# Order creation no longer requires user_id; we take it from token
class OrderCreate(BaseModel):
    status: str | None = "pending"
    items: list[OrderItemCreate]


class OrderItemOut(OrderItemBase):
    id: int
    product: ProductOut
    model_config = ConfigDict(from_attributes=True)


class OrderBase(BaseModel):
    status: str | None = "pending"


class OrderSummaryOut(BaseModel):
    id: int
    status: str | None = "pending"
    created_at: datetime
    model_config = ConfigDict(from_attributes=True)


class OrderOut(OrderBase):
    id: int
    user_id: int | None = None
    created_at: datetime
    items: list[OrderItemOut]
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
