import base64
import binascii
import json
from collections.abc import Sequence
from datetime import UTC, date, datetime, time, timedelta
from typing import Annotated, Any, cast

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.encoders import jsonable_encoder
from sqlalchemy import Select, case, false, func, insert, select, tuple_, update
from sqlalchemy.engine import CursorResult, Row
from sqlalchemy.orm import Session, joinedload
from sqlalchemy.orm.attributes import set_committed_value

from app import auth, database, models, sales_rollups, schemas
from app.database import get_db
from app.websockets import (
    STOCK_ROOMS,
    enqueue_broadcast,
    get_order_event_rooms,
    get_request_socket_id,
)
from app.websockets import sio as sio

router = APIRouter()

DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100
MAX_LEGACY_OFFSET = 1000
WRITE_BATCH_SIZE = 500
ALLOWED_ORDER_STATUSES = {s.value for s in schemas.OrderStatus}
ALLOWED_STATUS_TRANSITIONS: dict[str, set[str]] = {
    schemas.OrderStatus.PENDING.value: {schemas.OrderStatus.IN_PROGRESS.value},
    schemas.OrderStatus.IN_PROGRESS.value: {schemas.OrderStatus.COMPLETED.value},
}


def _encode_order_cursor(created_at: datetime, order_id: int) -> str:
    utc_dt = (
        created_at.replace(tzinfo=UTC)
        if created_at.tzinfo is None
        else created_at.astimezone(UTC)
    )
    payload = json.dumps(
        {"created_at": utc_dt.isoformat(), "id": order_id},
        separators=(",", ":"),
    ).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


def _decode_order_cursor(cursor: str) -> tuple[datetime, int]:
    if not cursor or cursor.strip() != cursor:
        raise HTTPException(status_code=400, detail="Invalid cursor")
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        raw = base64.urlsafe_b64decode(padded.encode("ascii"))
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError, binascii.Error, json.JSONDecodeError):
        raise HTTPException(status_code=400, detail="Invalid cursor") from None

    if not isinstance(data, dict) or set(data.keys()) != {"created_at", "id"}:
        raise HTTPException(status_code=400, detail="Invalid cursor")

    raw_created_at = data.get("created_at")
    raw_id = data.get("id")
    if (
        not isinstance(raw_created_at, str)
        or isinstance(raw_id, bool)
        or not isinstance(raw_id, int)
        or raw_id <= 0
    ):
        raise HTTPException(status_code=400, detail="Invalid cursor")

    try:
        parsed_dt = datetime.fromisoformat(raw_created_at)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid cursor") from None

    if parsed_dt.tzinfo is not None:
        parsed_dt = parsed_dt.astimezone(UTC).replace(tzinfo=None)
    return parsed_dt, raw_id


DbSession = Annotated[Session, Depends(get_db)]
CurrentUser = Annotated[models.User, Depends(auth.get_current_user)]
AsyncAuth = Annotated[auth.AsyncAuthContext, Depends(auth.get_async_auth_context)]


def _compute_order_total(order: models.Order | schemas.OrderOut) -> float:
    if isinstance(order, schemas.OrderOut):
        return round(float(order.total_price), 2)
    return round(
        sum(
            float(it.product.price) * it.quantity
            for it in order.items
            if it.product is not None
        ),
        2,
    )


def _serialize_order_summary(
    order: models.Order | schemas.OrderOut,
) -> dict[str, Any]:
    summary = schemas.OrderSummaryOut(
        id=order.id,
        status=order.status,
        created_at=order.created_at,
        total_price=_compute_order_total(order),
    )
    encoded: dict[str, Any] = jsonable_encoder(summary)
    return encoded


def _serialize_order_stock_delta(order_out: schemas.OrderOut) -> dict[str, Any]:
    seen_ids: set[int] = set()
    updated: list[schemas.ProductOut] = []
    for item in order_out.items:
        prod = getattr(item, "product", None)
        if prod is not None and prod.id not in seen_ids:
            seen_ids.add(prod.id)
            updated.append(prod)
    encoded: dict[str, Any] = jsonable_encoder(
        schemas.StockDeltaOut(updated=updated, deleted_ids=[])
    )
    return encoded


def _orders_with_details_query() -> Select[tuple[models.Order]]:
    return select(models.Order).options(
        joinedload(models.Order.items).joinedload(models.OrderItem.product)
    )


def _serialize_order(order: models.Order) -> schemas.OrderOut:
    if all(it.product is not None for it in order.items):
        return schemas.OrderOut.model_validate(order)

    items_out: list[schemas.OrderItemOut] = []
    for it in order.items:
        if it.product is not None:
            item_out = schemas.OrderItemOut.model_validate(it)
        else:
            item_out = schemas.OrderItemOut.model_construct(
                id=it.id,
                product_id=it.product_id,
                quantity=it.quantity,
                product=None,
                subtotal=0.0,
            )
        items_out.append(item_out)

    return schemas.OrderOut.model_construct(
        id=order.id,
        user_id=order.user_id,
        status=order.status,
        created_at=order.created_at,
        items=items_out,
        total_price=round(sum(item.subtotal for item in items_out), 2),
    )


def _create_order_sync(
    auth_ctx: auth.AsyncAuthContext,
    order: schemas.OrderCreate,
    request: Request,
) -> tuple[schemas.OrderOut, dict[str, Any], dict[str, Any]]:
    with database.session_scope(request) as db:
        current_user = auth.resolve_current_user(db, auth_ctx)
        user_id = current_user.id
        product_ids = sorted({item.product_id for item in order.items})
        product_map: dict[int, models.Product] = {}
        if product_ids:
            products = db.scalars(
                select(models.Product)
                .where(models.Product.id.in_(product_ids))
                .order_by(models.Product.id)
                .with_for_update()
            ).all()
            product_map = {prod.id: prod for prod in products}

        qty_by_product: dict[int, int] = {}
        for item in order.items:
            prod = product_map.get(item.product_id)
            if not prod:
                raise HTTPException(400, f"Product {item.product_id} does not exist")
            if item.quantity <= 0:
                raise HTTPException(400, f"Invalid quantity for product {prod.name}")
            qty_by_product[item.product_id] = (
                qty_by_product.get(item.product_id, 0) + item.quantity
            )

        for product_id, total_quantity in qty_by_product.items():
            prod = product_map[product_id]
            if prod.stock < total_quantity:
                raise HTTPException(
                    400,
                    f"Insufficient stock for {prod.name}. "
                    f"Available: {prod.stock}, requested: {total_quantity}",
                )

        if qty_by_product:
            sorted_deductions = [
                (pid, qty_by_product[pid]) for pid in sorted(qty_by_product)
            ]
            for idx in range(0, len(sorted_deductions), WRITE_BATCH_SIZE):
                chunk = sorted_deductions[idx : idx + WRITE_BATCH_SIZE]
                chunk_ids = [pid for pid, _ in chunk]
                stock_decrement = case(
                    dict(chunk),
                    value=models.Product.id,
                    else_=0,
                )
                db.execute(
                    update(models.Product)
                    .where(models.Product.id.in_(chunk_ids))
                    .values(stock=models.Product.stock - stock_decrement)
                    .execution_options(synchronize_session=False)
                )
            for product_id, total_quantity in sorted_deductions:
                prod = product_map[product_id]
                set_committed_value(prod, "stock", prod.stock - total_quantity)

        db_order = models.Order(
            user_id=user_id,
            status=order.status if order.status is not None else "pending",
        )
        db.add(db_order)
        db.flush()

        order_items: list[models.OrderItem] = []
        if order.items:
            item_rows = [
                {
                    "order_id": db_order.id,
                    "product_id": item.product_id,
                    "quantity": item.quantity,
                }
                for item in order.items
            ]
            inserted_ids: list[int] = []
            for idx in range(0, len(item_rows), WRITE_BATCH_SIZE):
                item_chunk = item_rows[idx : idx + WRITE_BATCH_SIZE]
                chunk_inserted_ids = list(
                    db.scalars(
                        insert(models.OrderItem)
                        .values(item_chunk)
                        .returning(models.OrderItem.id)
                    )
                )
                inserted_ids.extend(chunk_inserted_ids)

            for item, item_id in zip(order.items, inserted_ids, strict=True):
                db_item = models.OrderItem(
                    id=item_id,
                    order_id=db_order.id,
                    product_id=item.product_id,
                    quantity=item.quantity,
                )
                set_committed_value(db_item, "product", product_map[item.product_id])
                order_items.append(db_item)

        set_committed_value(db_order, "items", order_items)
        order_total = sum(
            item.quantity * float(product_map[item.product_id].price)
            for item in order.items
        )
        sales_rollups.record_order_created(
            db,
            db_order,
            order_total,
            has_active_items=bool(order.items),
        )
        order_out = _serialize_order(db_order)
        db.commit()

    order_summary = _serialize_order_summary(order_out)
    stock_delta = _serialize_order_stock_delta(order_out)
    return order_out, order_summary, stock_delta


def _cancel_order_sync(
    order_id: int,
    auth_ctx: auth.AsyncAuthContext,
    request: Request,
) -> tuple[schemas.OrderOut, dict[str, Any] | None, dict[str, Any] | None, bool]:
    with database.session_scope(request) as db:
        current_user = auth.resolve_current_user(db, auth_ctx)
        user_id = current_user.id
        is_manager = bool(current_user.is_manager)
        order = db.scalars(
            select(models.Order).where(models.Order.id == order_id)
        ).first()
        if not order:
            raise HTTPException(404, "Order not found")

        if not (order.user_id == user_id or is_manager):
            raise HTTPException(403, "Not authorized to cancel this order")

        if order.status in ("completed", "shipped"):
            raise HTTPException(400, "Cannot cancel order in current status")

        items = list(
            db.scalars(
                select(models.OrderItem)
                .where(models.OrderItem.order_id == order_id)
                .order_by(models.OrderItem.id)
            ).all()
        )
        set_committed_value(order, "items", items)

        qty_by_product: dict[int, int] = {}
        for it in items:
            if it.product_id is not None:
                qty_by_product[it.product_id] = (
                    qty_by_product.get(it.product_id, 0) + it.quantity
                )
        product_ids = sorted(qty_by_product)

        if order.status == "cancelled":
            product_map: dict[int, models.Product] = {}
            if product_ids:
                products = db.scalars(
                    select(models.Product)
                    .where(models.Product.id.in_(product_ids))
                    .order_by(models.Product.id)
                ).all()
                product_map = {prod.id: prod for prod in products}
            for it in items:
                set_committed_value(
                    it,
                    "product",
                    product_map.get(it.product_id)
                    if it.product_id is not None
                    else None,
                )
            return _serialize_order(order), None, None, False

        product_map = {}
        if product_ids:
            products = db.scalars(
                select(models.Product)
                .where(models.Product.id.in_(product_ids))
                .order_by(models.Product.id)
                .with_for_update()
            ).all()
            product_map = {prod.id: prod for prod in products}

        update_result = cast(
            CursorResult[Any],
            db.execute(
                update(models.Order)
                .where(
                    models.Order.id == order_id,
                    models.Order.status.notin_(("completed", "shipped", "cancelled")),
                )
                .values(status="cancelled")
                .execution_options(synchronize_session=False)
            ),
        )
        if (update_result.rowcount or 0) == 0:
            if order in db:
                db.expunge(order)
            for it in items:
                if it in db:
                    db.expunge(it)
            db.rollback()

            latest_status = db.scalar(
                select(models.Order.status).where(models.Order.id == order_id)
            )
            if latest_status is None:
                raise HTTPException(404, "Order not found")
            if latest_status in ("completed", "shipped"):
                raise HTTPException(400, "Cannot cancel order in current status")

            refreshed_map: dict[int, models.Product] = {}
            if product_ids:
                refreshed_products = db.scalars(
                    select(models.Product)
                    .where(models.Product.id.in_(product_ids))
                    .order_by(models.Product.id)
                ).all()
                refreshed_map = {prod.id: prod for prod in refreshed_products}
            set_committed_value(order, "status", latest_status)
            set_committed_value(order, "items", items)
            for it in items:
                set_committed_value(
                    it,
                    "product",
                    refreshed_map.get(it.product_id)
                    if it.product_id is not None
                    else None,
                )
            return _serialize_order(order), None, None, False

        existing_restocks = [
            (pid, qty_by_product[pid]) for pid in product_ids if pid in product_map
        ]
        if existing_restocks:
            for idx in range(0, len(existing_restocks), WRITE_BATCH_SIZE):
                chunk = existing_restocks[idx : idx + WRITE_BATCH_SIZE]
                chunk_ids = [pid for pid, _ in chunk]
                stock_increment = case(
                    dict(chunk),
                    value=models.Product.id,
                    else_=0,
                )
                db.execute(
                    update(models.Product)
                    .where(models.Product.id.in_(chunk_ids))
                    .values(stock=models.Product.stock + stock_increment)
                    .execution_options(synchronize_session=False)
                )
            for pid, total_quantity in existing_restocks:
                prod = product_map[pid]
                set_committed_value(prod, "stock", prod.stock + total_quantity)

        set_committed_value(order, "status", "cancelled")
        for it in items:
            set_committed_value(
                it,
                "product",
                product_map.get(it.product_id) if it.product_id is not None else None,
            )

        active_items = [
            it
            for it in items
            if it.product_id is not None and it.product_id in product_map
        ]
        cancelled_total = sum(
            it.quantity * float(product_map[it.product_id].price)
            for it in active_items
            if it.product_id is not None
        )
        sales_rollups.record_order_status_transition(
            db,
            order,
            was_active=True,
            is_active=False,
            order_total=cancelled_total,
            has_active_items=bool(active_items),
        )

        order_out = _serialize_order(order)
        db.commit()

    cancelled_payload = {
        **_serialize_order_summary(order_out),
        "order_id": order_out.id,
    }
    stock_delta = _serialize_order_stock_delta(order_out)
    return order_out, cancelled_payload, stock_delta, True


@router.post("/", response_model=schemas.OrderOut)
@router.post("", response_model=schemas.OrderOut, include_in_schema=False)
async def create_order(
    order: schemas.OrderCreate,
    request: Request,
    auth_ctx: AsyncAuth,
) -> schemas.OrderOut:
    order_out, order_summary, stock_delta = await run_in_threadpool(
        _create_order_sync,
        auth_ctx,
        order,
        request,
    )

    # Notify listeners with lightweight summary and stock delta data
    skip_sid = get_request_socket_id(request)
    enqueue_broadcast(
        "new_order",
        order_summary,
        room=get_order_event_rooms(order_out.user_id),
        skip_sid=skip_sid,
    )
    enqueue_broadcast(
        "stock_update",
        stock_delta,
        room=STOCK_ROOMS,
        skip_sid=skip_sid,
    )

    return order_out


@router.post("/{order_id}/cancel", response_model=schemas.OrderOut)
async def cancel_order(
    order_id: int,
    request: Request,
    auth_ctx: AsyncAuth,
) -> schemas.OrderOut:
    order_out, cancelled_payload, stock_delta, did_cancel = await run_in_threadpool(
        _cancel_order_sync,
        order_id,
        auth_ctx,
        request,
    )
    if did_cancel:
        skip_sid = get_request_socket_id(request)
        enqueue_broadcast(
            "stock_update",
            stock_delta,
            room=STOCK_ROOMS,
            skip_sid=skip_sid,
        )
        enqueue_broadcast(
            "order_cancelled",
            cancelled_payload,
            room=get_order_event_rooms(order_out.user_id),
            skip_sid=skip_sid,
        )

    return order_out


@router.get("/{order_id}", response_model=schemas.OrderOut)
def get_order(
    order_id: int,
    db: DbSession,
    current_user: CurrentUser,
) -> schemas.OrderOut:
    order = (
        db.scalars(_orders_with_details_query().where(models.Order.id == order_id))
        .unique()
        .first()
    )
    if not order:
        raise HTTPException(404, "Order not found")
    if order.user_id != current_user.id and not current_user.is_manager:
        raise HTTPException(
            status_code=403, detail="Not authorized to access this order"
        )
    return _serialize_order(order)


def _update_order_sync(
    order_id: int,
    status: str,
    auth_ctx: auth.AsyncAuthContext,
    request: Request,
) -> tuple[schemas.OrderOut, dict[str, Any]]:
    with database.session_scope(request) as db:
        current_user = auth.resolve_current_user(db, auth_ctx)
        order = (
            db.scalars(_orders_with_details_query().where(models.Order.id == order_id))
            .unique()
            .first()
        )
        if not order:
            raise HTTPException(status_code=404, detail="Order not found")

        if not (current_user.is_manager or order.user_id == current_user.id):
            raise HTTPException(
                status_code=403, detail="Not authorized to update this order"
            )

        if status not in ALLOWED_ORDER_STATUSES:
            raise HTTPException(status_code=400, detail="Invalid order status")

        if status == schemas.OrderStatus.CANCELLED.value:
            raise HTTPException(
                status_code=400,
                detail="Use the cancel endpoint to cancel an order",
            )

        allowed_next = ALLOWED_STATUS_TRANSITIONS.get(order.status, set())
        if status not in allowed_next:
            raise HTTPException(
                status_code=400,
                detail=f"Cannot transition order from '{order.status}' to '{status}'",
            )

        order.status = status
        db.flush()
        order_out = _serialize_order(order)
        db.commit()

    order_summary = _serialize_order_summary(order_out)
    return order_out, order_summary


@router.put("/{order_id}", response_model=schemas.OrderOut)
async def update_order(
    order_id: int,
    status: str,
    request: Request,
    auth_ctx: AsyncAuth,
) -> schemas.OrderOut:
    order_out, order_summary = await run_in_threadpool(
        _update_order_sync,
        order_id,
        status,
        auth_ctx,
        request,
    )
    skip_sid = get_request_socket_id(request)
    enqueue_broadcast(
        "order_updated",
        order_summary,
        room=get_order_event_rooms(order_out.user_id),
        skip_sid=skip_sid,
    )
    return order_out


@router.get("/", response_model=list[schemas.OrderSummaryOut])
@router.get("", response_model=list[schemas.OrderSummaryOut], include_in_schema=False)
def list_orders(
    response: Response,
    db: DbSession,
    current_user: CurrentUser,
    status: str | None = None,
    date_filter: date | None = None,
    limit: Annotated[
        int,
        Query(
            ge=1,
            le=MAX_PAGE_SIZE,
            description=f"Maximum number of orders to return (1..{MAX_PAGE_SIZE})",
        ),
    ] = DEFAULT_PAGE_SIZE,
    offset: Annotated[
        int,
        Query(
            ge=0,
            le=MAX_LEGACY_OFFSET,
            description=(
                f"Legacy offset (0..{MAX_LEGACY_OFFSET}); prefer cursor pagination"
            ),
        ),
    ] = 0,
    cursor: Annotated[
        str | None,
        Query(
            description="Opaque keyset cursor returned in X-Next-Cursor",
        ),
    ] = None,
) -> Sequence[Row[tuple[int, str, datetime, float]]]:
    if cursor is not None and offset > 0:
        raise HTTPException(
            status_code=400,
            detail="Cannot combine 'cursor' with non-zero 'offset'",
        )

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
    stmt = select(
        models.Order.id,
        models.Order.status,
        models.Order.created_at,
        total_price_subquery.label("total_price"),
    )
    if not current_user.is_manager:
        if current_user.id is None:
            stmt = stmt.where(false())
        else:
            stmt = stmt.where(models.Order.user_id == current_user.id)
    if status:
        stmt = stmt.where(models.Order.status == status)
    if date_filter is not None:
        start_dt = datetime.combine(date_filter, time.min)
        next_day_dt = start_dt + timedelta(days=1)
        stmt = stmt.where(
            models.Order.created_at >= start_dt,
            models.Order.created_at < next_day_dt,
        )
    if cursor is not None:
        cursor_created_at, cursor_id = _decode_order_cursor(cursor)
        stmt = stmt.where(
            tuple_(models.Order.created_at, models.Order.id)
            < (cursor_created_at, cursor_id)
        )

    ordered_stmt = stmt.order_by(models.Order.created_at.desc(), models.Order.id.desc())
    if cursor is None and offset > 0:
        ordered_stmt = ordered_stmt.offset(offset)
    rows = db.execute(ordered_stmt.limit(limit + 1)).all()
    has_more = len(rows) > limit
    page_rows = rows[:limit]
    response.headers["X-Has-More"] = "true" if has_more else "false"
    if has_more and page_rows:
        last_row = page_rows[-1]
        response.headers["X-Next-Cursor"] = _encode_order_cursor(
            last_row[2], last_row[0]
        )
    return page_rows
