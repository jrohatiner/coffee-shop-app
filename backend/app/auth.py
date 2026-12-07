import os
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any, Literal

import bcrypt
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordBearer
from jose import JWTError, jwt
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import database, models, schemas


def is_production_env() -> bool:
    return os.getenv("APP_ENV", "").strip().lower() == "production" or bool(
        os.getenv("K_SERVICE", "").strip()
    )


if not is_production_env():
    try:
        from dotenv import load_dotenv

        load_dotenv()
    except Exception:
        pass


class ConfigurationError(RuntimeError, ValueError):
    """Raised when application configuration is missing or insecure."""

    pass


INSECURE_SECRETS = {
    "dev_secret_key",
    "dev-secret",
    "secret",
    "password",
    "changeme",
    "replace-me",
    "replace-with-strong-random",
    "replace-with-a-strong-random-secret",
    "your_project_id",
    "your_db_password",
}
PRODUCTION_PLACEHOLDER_MARKERS = (
    "replace-me",
    "replace_me",
    "replace-with",
    "dev_secret_key",
    "your_project_id",
    "your_db_password",
    "your-project-id",
    "your-db-password",
    "changeme",
    "local-dev-secret-not-for-production",
)
MIN_SECRET_LENGTH = 8
PRODUCTION_MIN_SECRET_LENGTH = 32


def get_jwt_secret() -> str:
    secret = os.getenv("JWT_SECRET")
    if secret is None or not secret.strip():
        raise ConfigurationError("JWT_SECRET environment variable is missing or blank.")
    secret = secret.strip()
    lower_secret = secret.lower()
    if lower_secret in INSECURE_SECRETS or len(secret) < MIN_SECRET_LENGTH:
        raise ConfigurationError(
            "JWT_SECRET environment variable is insecure. "
            "Please provide a strong, unpredictable secret."
        )
    if is_production_env():
        if any(marker in lower_secret for marker in PRODUCTION_PLACEHOLDER_MARKERS):
            raise ConfigurationError(
                "JWT_SECRET environment variable uses an unconfigured "
                "placeholder value in production."
            )
        if len(secret) < PRODUCTION_MIN_SECRET_LENGTH:
            raise ConfigurationError(
                "JWT_SECRET environment variable is insecure in production: "
                f"minimum length is {PRODUCTION_MIN_SECRET_LENGTH} characters."
            )
    return secret


SECRET_KEY = get_jwt_secret()
ALGORITHM = "HS256"
ACCESS_TOKEN_EXPIRE_MINUTES = 60

oauth2_scheme = OAuth2PasswordBearer(tokenUrl="/auth/token")


def verify_password(plain_password: str, hashed_password: str) -> bool:
    hashed_bytes = hashed_password.encode("utf-8")
    if hashed_bytes.startswith(b"$2") and len(hashed_bytes) < 29:
        return False
    try:
        return bcrypt.checkpw(
            plain_password.encode("utf-8"),
            hashed_bytes,
        )
    except ValueError:
        return False


def get_password_hash(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")


def authenticate_user(
    db: Session, username: str, password: str
) -> models.User | Literal[False]:
    try:
        user = db.scalars(
            select(models.User).where(models.User.username == username)
        ).first()
        if not user:
            return False
        hashed_password = user.hashed_password
        _ = (user.id, user.username, user.is_manager)
        db.expunge(user)
    finally:
        db.close()

    if not verify_password(password, hashed_password):
        return False
    return user


def create_access_token(
    data: dict[str, Any], expires_delta: timedelta | None = None
) -> str:
    to_encode = data.copy()
    expire = datetime.now(UTC) + (
        expires_delta or timedelta(minutes=ACCESS_TOKEN_EXPIRE_MINUTES)
    )
    to_encode.update({"exp": expire})
    encoded_jwt: str = jwt.encode(to_encode, get_jwt_secret(), algorithm=ALGORITHM)
    return encoded_jwt


def get_user_from_token(
    token: str,
    request: Request | None = None,
    *,
    app: Any = None,
) -> models.User | None:
    if not token or not token.strip():
        return None
    raw_token = token.strip()
    if raw_token.lower().startswith("bearer "):
        raw_token = raw_token[7:].strip()
    if not raw_token:
        return None
    try:
        payload = jwt.decode(raw_token, get_jwt_secret(), algorithms=[ALGORITHM])
        username = payload.get("sub")
        if not isinstance(username, str) or not username:
            return None
    except JWTError:
        return None

    with database.session_scope(request, app=app) as db:
        user = db.scalars(
            select(models.User).where(models.User.username == username)
        ).first()
        if user is None:
            return None
        _ = (user.id, user.username, user.hashed_password, user.is_manager)
        db.expunge(user)
        return user


def get_current_user(
    request: Request,
    token: Annotated[str, Depends(oauth2_scheme)],
) -> models.User:
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )
    try:
        payload = jwt.decode(token, get_jwt_secret(), algorithms=[ALGORITHM])
        username: str | None = payload.get("sub")
        if username is None:
            raise credentials_exception
        raw_user_id = payload.get("user_id")
        raw_is_manager = payload.get("is_manager")
        token_data = schemas.TokenData(
            username=username,
            user_id=(
                raw_user_id
                if isinstance(raw_user_id, int) and not isinstance(raw_user_id, bool)
                else None
            ),
            is_manager=raw_is_manager if isinstance(raw_is_manager, bool) else None,
        )
    except JWTError as err:
        raise credentials_exception from err

    with database.session_scope(request) as db:
        user = db.scalars(
            select(models.User).where(models.User.username == token_data.username)
        ).first()
        if user is None:
            raise credentials_exception
        _ = (user.id, user.username, user.hashed_password, user.is_manager)
        db.expunge(user)
        return user
