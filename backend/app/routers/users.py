from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, load_only

from app import auth, models, schemas
from app.auth import get_password_hash
from app.database import get_db

router = APIRouter()

DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100

DbSession = Annotated[Session, Depends(get_db)]
CurrentUser = Annotated[models.User, Depends(auth.get_current_user)]


@router.post("/", response_model=schemas.UserOut)
@router.post("", response_model=schemas.UserOut, include_in_schema=False)
def create_user(
    user: schemas.UserCreate,
    db: DbSession,
    current_user: CurrentUser,
) -> models.User:
    try:
        if not current_user.is_manager:
            raise HTTPException(403, "Only managers can create users")
        if db.scalars(
            select(models.User).where(models.User.username == user.username)
        ).first():
            raise HTTPException(400, "Username already exists")
    finally:
        db.close()

    hashed_password = get_password_hash(user.password)

    u = models.User(
        username=user.username,
        hashed_password=hashed_password,
        is_manager=bool(user.is_manager),
    )
    try:
        db.add(u)
        db.commit()
        db.refresh(u)
        db.expunge(u)
    except IntegrityError as err:
        db.rollback()
        raise HTTPException(400, "Username already exists") from err
    finally:
        db.close()
    return u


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

    db.delete(u)
    db.commit()
    return {"detail": "User deleted"}
