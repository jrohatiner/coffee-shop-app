from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, load_only

from app import auth, database, models, schemas
from app.auth import get_password_hash
from app.database import get_db

router = APIRouter()

DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100
_DEFAULT_GET_PASSWORD_HASH = get_password_hash

DbSession = Annotated[Session, Depends(get_db)]
CurrentUser = Annotated[models.User, Depends(auth.get_current_user)]


@router.post("/", response_model=schemas.UserOut)
@router.post("", response_model=schemas.UserOut, include_in_schema=False)
def create_user(
    user: schemas.UserCreate,
    db: DbSession,
    current_user: CurrentUser,
) -> schemas.UserOut:
    try:
        if not current_user.is_manager:
            raise HTTPException(403, "Only managers can create users")
def _ensure_username_available(request: Request, username: str) -> None:
    with database.session_scope(request) as db:
        if db.scalars(
            select(models.User).where(models.User.username == username)
        ).first():
            raise HTTPException(400, "Username already exists")


def _insert_created_user(
    request: Request,
    username: str,
    hashed_password: str,
    is_manager: bool,
) -> models.User:
    u = models.User(
        username=username,
        hashed_password=hashed_password,
        is_manager=is_manager,
    )
    try:
        db.add(u)
        db.flush()
        user_out = schemas.UserOut.model_validate(u)
        db.commit()
    except IntegrityError as err:
        db.rollback()
        raise HTTPException(400, "Username already exists") from err
    finally:
        db.close()
    return user_out
    with database.session_scope(request) as db:
        try:
            db.add(u)
            db.commit()
            db.refresh(u)
            _ = (u.id, u.username, u.is_manager)
            db.expunge(u)
        except IntegrityError as err:
            db.rollback()
            raise HTTPException(400, "Username already exists") from err
    return u


@router.post("/", response_model=schemas.UserOut)
@router.post("", response_model=schemas.UserOut, include_in_schema=False)
async def create_user(
    user: schemas.UserCreate,
    request: Request,
    current_user: CurrentUser,
) -> models.User:
    if not current_user.is_manager:
        raise HTTPException(403, "Only managers can create users")

    await run_in_threadpool(_ensure_username_available, request, user.username)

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
            description="Number of users to skip (must be >= 0)",
        ),
    ] = 0,
) -> list[models.User]:
    if not current_user.is_manager:
        raise HTTPException(403, "Only managers can view users")
    rows = list(
        db.scalars(
            select(models.User)
            .options(
                load_only(
                    models.User.id,
                    models.User.username,
                    models.User.is_manager,
                )
            )
            .order_by(models.User.id.asc())
            .offset(offset)
            .limit(limit + 1)
        ).all()
    )
    has_more = len(rows) > limit
    response.headers["X-Has-More"] = "true" if has_more else "false"
    return rows[:limit]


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
