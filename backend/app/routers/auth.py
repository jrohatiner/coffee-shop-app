from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from fastapi.security import OAuth2PasswordRequestForm
from sqlalchemy import select

from app import auth, database, models, schemas

router = APIRouter()


def _load_user_for_login(
    request: Request,
    username: str,
) -> models.User | None:
    with database.session_scope(request) as db:
        user = db.scalars(
            select(models.User).where(models.User.username == username)
        ).first()
        if user is None:
            return None
        _ = (user.id, user.username, user.hashed_password, user.is_manager)
        db.expunge(user)
        return user


@router.post("/token", response_model=schemas.Token)
async def login(
    request: Request,
    form_data: Annotated[OAuth2PasswordRequestForm, Depends()],
) -> dict[str, str]:
    user = await run_in_threadpool(_load_user_for_login, request, form_data.username)
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect username or password",
        )
    is_valid = await auth.verify_password_async(
        form_data.password,
        user.hashed_password,
    )
    if not is_valid:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect username or password",
        )
    token = auth.create_access_token(
        {
            "sub": user.username,
            "user_id": user.id,
            "is_manager": bool(user.is_manager),
        }
    )
    return {"access_token": token, "token_type": "bearer"}


@router.get("/me", response_model=schemas.UserOut)
def me(
    current_user: Annotated[models.User, Depends(auth.get_current_user)],
) -> models.User:
    return current_user
