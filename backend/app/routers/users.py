import base64
import binascii
import json
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, load_only

from app import auth, database, models, schemas
from app.auth import get_password_hash
from app.database import get_db
from app.pagination import (
    DEFAULT_PAGE_SIZE as DEFAULT_PAGE_SIZE,
)
from app.pagination import (
    MAX_LEGACY_OFFSET as MAX_LEGACY_OFFSET,
)
from app.pagination import (
    MAX_PAGE_SIZE as MAX_PAGE_SIZE,
)

router = APIRouter()

_DEFAULT_GET_PASSWORD_HASH = get_password_hash


def _encode_user_cursor(user_id: int) -> str:
    payload = json.dumps(
        {"id": user_id},
        separators=(",", ":"),
    ).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


def _decode_user_cursor(cursor: str) -> int:
    if not cursor or cursor.strip() != cursor:
        raise HTTPException(status_code=400, detail="Invalid cursor")
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        raw = base64.urlsafe_b64decode(padded.encode("ascii"))
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError, binascii.Error, json.JSONDecodeError):
        raise HTTPException(status_code=400, detail="Invalid cursor") from None

    if not isinstance(data, dict) or set(data.keys()) != {"id"}:
        raise HTTPException(status_code=400, detail="Invalid cursor")

    raw_id = data.get("id")
    if isinstance(raw_id, bool) or not isinstance(raw_id, int) or raw_id <= 0:
        raise HTTPException(status_code=400, detail="Invalid cursor")

    return raw_id


DbSession = Annotated[Session, Depends(get_db)]
CurrentUser = Annotated[models.User, Depends(auth.get_current_user)]
AsyncAuthContext = Annotated[
    auth.AsyncAuthContext, Depends(auth.get_async_auth_context)
]


def _ensure_manager_and_username_available(
    auth_ctx: auth.AsyncAuthContext,
    request: Request,
    username: str,
) -> None:
    with database.session_scope(request) as db:
        current_user = auth.resolve_current_user(db, auth_ctx)
        if not current_user.is_manager:
            raise HTTPException(403, "Only managers can create users")
        if db.scalars(
            select(models.User).where(models.User.username == username)
        ).first():
            raise HTTPException(400, "Username already exists")


def _insert_created_user(
    request: Request,
    username: str,
    hashed_password: str,
    is_manager: bool,
) -> schemas.UserOut:
    u = models.User(
        username=username,
        hashed_password=hashed_password,
        is_manager=is_manager,
    )
    with database.session_scope(request) as db:
        try:
            db.add(u)
            db.flush()
            user_out = schemas.UserOut.model_validate(u)
            db.commit()
        except IntegrityError as err:
            db.rollback()
            raise HTTPException(400, "Username already exists") from err
    return user_out


@router.post("/", response_model=schemas.UserOut)
@router.post("", response_model=schemas.UserOut, include_in_schema=False)
async def create_user(
    user: schemas.UserCreate,
    request: Request,
    auth_ctx: AsyncAuthContext,
) -> schemas.UserOut:
    await run_in_threadpool(
        _ensure_manager_and_username_available,
        auth_ctx,
        request,
        user.username,
    )

    custom_hash_fn = (
        get_password_hash
        if get_password_hash is not _DEFAULT_GET_PASSWORD_HASH
        else None
    )
    hashed_password = await auth.get_password_hash_async(
        user.password,
        hash_fn=custom_hash_fn,
    )

    return await run_in_threadpool(
        _insert_created_user,
        request,
        user.username,
        hashed_password,
        bool(user.is_manager),
    )


@router.get("/", response_model=list[schemas.UserOut])
@router.get("", response_model=list[schemas.UserOut], include_in_schema=False)
def list_users(
    response: Response,
    db: DbSession,
    current_user: CurrentUser,
    limit: Annotated[
        int,
        Query(
            ge=1,
            le=MAX_PAGE_SIZE,
            description=f"Maximum number of users to return (1..{MAX_PAGE_SIZE})",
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
) -> list[models.User]:
    if not current_user.is_manager:
        raise HTTPException(403, "Only managers can view users")
    if cursor is not None and offset > 0:
        raise HTTPException(
            status_code=400,
            detail="Cannot combine 'cursor' with non-zero 'offset'",
        )

    stmt = select(models.User).options(
        load_only(
            models.User.id,
            models.User.username,
            models.User.is_manager,
        )
    )
    if cursor is not None:
        cursor_id = _decode_user_cursor(cursor)
        stmt = stmt.where(models.User.id > cursor_id)

    ordered_stmt = stmt.order_by(models.User.id.asc())
    if cursor is None and offset > 0:
        ordered_stmt = ordered_stmt.offset(offset)

    rows = list(db.scalars(ordered_stmt.limit(limit + 1)).all())
    has_more = len(rows) > limit
    page_rows = rows[:limit]
    response.headers["X-Has-More"] = "true" if has_more else "false"
    if has_more and page_rows:
        response.headers["X-Next-Cursor"] = _encode_user_cursor(page_rows[-1].id)
    return page_rows


@router.delete("/{user_id}")
def delete_user(
    user_id: int,
    db: DbSession,
    current_user: CurrentUser,
) -> dict[str, str]:
    if not current_user.is_manager:
        raise HTTPException(403, "Only managers can delete users")

    u = db.scalars(select(models.User).where(models.User.id == user_id)).first()
    if not u:
        raise HTTPException(404, "User not found")

    if u.id == current_user.id:
        raise HTTPException(400, "Cannot delete your own account")

    if u.is_manager:
        other_manager = db.scalars(
            select(models.User.id)
            .where(models.User.is_manager.is_(True), models.User.id != u.id)
            .limit(1)
        ).first()
        if other_manager is None:
            raise HTTPException(400, "Cannot delete the last remaining manager account")

    has_orders = db.scalars(
        select(models.Order.id).where(models.Order.user_id == user_id).limit(1)
    ).first()
    if has_orders is not None:
        raise HTTPException(400, "Cannot delete a user who owns existing orders")

    try:
        db.delete(u)
        db.commit()
    except IntegrityError as err:
        db.rollback()
        raise HTTPException(
            400, "Cannot delete a user who owns existing orders"
        ) from err
    return {"detail": "User deleted"}
