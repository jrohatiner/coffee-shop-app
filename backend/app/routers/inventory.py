from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.encoders import jsonable_encoder
from sqlalchemy import select, tuple_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app import auth, database, models, sales_rollups, schemas
from app.database import get_db
from app.pagination import (
    DEFAULT_PAGE_SIZE as DEFAULT_PAGE_SIZE,
)
from app.pagination import (
    HAS_MORE_HEADER,
    INVALID_CURSOR_DETAIL,
    NEXT_CURSOR_HEADER,
    LegacyPagination,
    apply_lookahead_page,
    decode_cursor,
    encode_cursor,
    validate_cursor_id,
)
from app.pagination import (
    MAX_LEGACY_OFFSET as MAX_LEGACY_OFFSET,
)
from app.pagination import (
    MAX_PAGE_SIZE as MAX_PAGE_SIZE,
)
from app.websockets import (
    STOCK_ROOMS,
    enqueue_broadcast,
    get_request_socket_id,
)
from app.websockets import sio as sio

router = APIRouter()

DbSession = Annotated[Session, Depends(get_db)]
CurrentUser = Annotated[models.User, Depends(auth.get_current_user)]
AsyncAuth = Annotated[auth.AsyncAuthContext, Depends(auth.get_async_auth_context)]


def _to_product_out(product: models.Product) -> schemas.ProductOut:
    return schemas.ProductOut.model_validate(product)


def _serialize_stock_delta(
    updated: list[schemas.ProductOut],
    deleted_ids: list[int],
) -> dict[str, Any]:
    encoded: dict[str, Any] = jsonable_encoder(
        schemas.StockDeltaOut(updated=updated, deleted_ids=deleted_ids)
    )
    return encoded


def _create_inventory_item_sync(
    auth_ctx: auth.AsyncAuthContext,
    product_in: schemas.ProductCreate,
    request: Request,
) -> tuple[schemas.ProductOut, dict[str, Any]]:
    with database.session_scope(request) as db:
        current_user = auth.resolve_current_user(db, auth_ctx)
        if not current_user.is_manager:
            raise HTTPException(403, "Only managers can add products")

        existing = db.scalars(
            select(models.Product).where(models.Product.name == product_in.name)
        ).first()
        if existing:
            raise HTTPException(400, "Product name already exists")

        product = models.Product(**product_in.model_dump())
        try:
            db.add(product)
            db.flush()
            product_out = _to_product_out(product)
            stock_delta = _serialize_stock_delta(updated=[product_out], deleted_ids=[])
            db.commit()
        except IntegrityError as err:
            db.rollback()
            raise HTTPException(400, "Product name already exists") from err
        return product_out, stock_delta


def _update_inventory_sync(
    auth_ctx: auth.AsyncAuthContext,
    product_id: int,
    product_update: schemas.ProductCreate,
    request: Request,
) -> tuple[schemas.ProductOut, dict[str, Any]]:
    with database.session_scope(request) as db:
        current_user = auth.resolve_current_user(db, auth_ctx)
        if not current_user.is_manager:
            raise HTTPException(403, "Only managers can update products")

        product = db.scalars(
            select(models.Product)
            .where(models.Product.id == product_id)
            .with_for_update()
        ).first()
        if not product:
            raise HTTPException(404, "Product not found")

        existing = db.scalars(
            select(models.Product).where(
                models.Product.name == product_update.name,
                models.Product.id != product_id,
            )
        ).first()
        if existing:
            raise HTTPException(400, "Product name already exists")

        old_price = float(product.price)
        product.name = product_update.name
        product.price = product_update.price
        product.stock = product_update.stock

        try:
            db.flush()
            sales_rollups.enqueue_product_price_change(
                db,
                product_id=product_id,
                old_price=old_price,
                new_price=float(product.price),
            )
            product_out = _to_product_out(product)
            stock_delta = _serialize_stock_delta(updated=[product_out], deleted_ids=[])
            db.commit()
        except IntegrityError as err:
            db.rollback()
            raise HTTPException(400, "Product name already exists") from err
        return product_out, stock_delta


def _delete_inventory_item_sync(
    auth_ctx: auth.AsyncAuthContext,
    product_id: int,
    request: Request,
) -> tuple[dict[str, str], dict[str, Any]]:
    with database.session_scope(request) as db:
        current_user = auth.resolve_current_user(db, auth_ctx)
        if not current_user.is_manager:
            raise HTTPException(403, "Only managers can delete products")

        product = db.scalars(
            select(models.Product).where(models.Product.id == product_id)
        ).first()
        if not product:
            raise HTTPException(404, "Product not found")

        in_use = db.scalars(
            select(models.OrderItem)
            .where(models.OrderItem.product_id == product_id)
            .limit(1)
        ).first()
        if in_use:
            raise HTTPException(400, "Cannot delete a product used in existing orders")

        deleted_id = product.id
        stock_delta = _serialize_stock_delta(updated=[], deleted_ids=[deleted_id])
        db.delete(product)
        db.flush()
        db.commit()
        return {"detail": "Product deleted"}, stock_delta


def _escape_like_pattern(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _encode_product_cursor(name: str, product_id: int) -> str:
    return encode_cursor({"name": name, "id": product_id})


def _decode_product_cursor(cursor: str) -> tuple[str, int]:
    data = decode_cursor(
        cursor,
        expected_keys={"name", "id"},
        status_code=422,
    )
    raw_name = data.get("name")
    if not isinstance(raw_name, str):
        raise HTTPException(status_code=422, detail=INVALID_CURSOR_DETAIL)
    product_id = validate_cursor_id(data.get("id"), status_code=422)
    return raw_name, product_id


@router.get("/", response_model=list[schemas.ProductOut])
@router.get("", response_model=list[schemas.ProductOut], include_in_schema=False)
def get_inventory(
    response: Response,
    db: DbSession,
    current_user: CurrentUser,
    pagination: LegacyPagination,
    q: Annotated[
        str | None,
        Query(
            description="Optional case-insensitive product name search filter",
        ),
    ] = None,
    cursor: Annotated[
        str | None,
        Query(
            description="Opaque keyset cursor returned in X-Next-Cursor",
        ),
    ] = None,
) -> list[models.Product]:
    if cursor is not None and pagination.offset > 0:
        raise HTTPException(
            status_code=422,
            detail="Cannot combine 'cursor' with non-zero 'offset'",
        )

    stmt = select(models.Product)
    search_term = q.strip() if q else ""
    if search_term:
        escaped = _escape_like_pattern(search_term)
        stmt = stmt.where(models.Product.name.ilike(f"%{escaped}%", escape="\\"))
    if cursor is not None:
        cursor_name, cursor_id = _decode_product_cursor(cursor)
        stmt = stmt.where(
            tuple_(models.Product.name, models.Product.id) > (cursor_name, cursor_id)
        )

    ordered_stmt = stmt.order_by(models.Product.name.asc(), models.Product.id.asc())
    if cursor is None and pagination.offset > 0:
        ordered_stmt = ordered_stmt.offset(pagination.offset)
    rows = db.scalars(ordered_stmt.limit(pagination.fetch_limit)).all()
    page_rows = apply_lookahead_page(rows, pagination.limit, response)
    if response.headers.get(HAS_MORE_HEADER) == "true" and page_rows:
        last_row = page_rows[-1]
        response.headers[NEXT_CURSOR_HEADER] = _encode_product_cursor(
            last_row.name, last_row.id
        )
    return page_rows


@router.post("/", response_model=schemas.ProductOut, status_code=201)
@router.post(
    "",
    response_model=schemas.ProductOut,
    status_code=201,
    include_in_schema=False,
)
async def create_inventory_item(
    product_in: schemas.ProductCreate,
    request: Request,
    auth_ctx: AsyncAuth,
) -> schemas.ProductOut:
    product_out, stock_delta = await run_in_threadpool(
        _create_inventory_item_sync,
        auth_ctx,
        product_in,
        request,
    )
    enqueue_broadcast(
        "stock_update",
        stock_delta,
        room=STOCK_ROOMS,
        skip_sid=get_request_socket_id(request),
    )
    return product_out


@router.put("/{product_id}", response_model=schemas.ProductOut)
async def update_inventory(
    product_id: int,
    product_update: schemas.ProductCreate,
    request: Request,
    auth_ctx: AsyncAuth,
) -> schemas.ProductOut:
    product_out, stock_delta = await run_in_threadpool(
        _update_inventory_sync,
        auth_ctx,
        product_id,
        product_update,
        request,
    )
    sales_rollups.notify_rollup_worker()
    enqueue_broadcast(
        "stock_update",
        stock_delta,
        room=STOCK_ROOMS,
        skip_sid=get_request_socket_id(request),
    )
    return product_out


@router.delete("/{product_id}")
async def delete_inventory_item(
    product_id: int,
    request: Request,
    auth_ctx: AsyncAuth,
) -> dict[str, str]:
    result, stock_delta = await run_in_threadpool(
        _delete_inventory_item_sync,
        auth_ctx,
        product_id,
        request,
    )
    enqueue_broadcast(
        "stock_update",
        stock_delta,
        room=STOCK_ROOMS,
        skip_sid=get_request_socket_id(request),
    )
    return result
