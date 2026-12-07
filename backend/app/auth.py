import inspect
import os
from collections.abc import Callable, Iterator
import asyncio
import atexit
import math
import os
import threading
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Annotated, Any, Literal, ParamSpec, TypeVar

import bcrypt
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordBearer
from jose import JWTError, jwt
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import database, models, schemas

_P = ParamSpec("_P")
_T = TypeVar("_T")
BCRYPT_THREAD_NAME_PREFIX = "bcrypt-worker"
DEFAULT_BCRYPT_MAX_QUEUE_SIZE = 64


def _detect_cgroup_cpu_limit() -> int | None:
    cgroup_v2 = Path("/sys/fs/cgroup/cpu.max")
    try:
        if cgroup_v2.is_file():
            parts = cgroup_v2.read_text(encoding="utf-8").strip().split()
            if len(parts) == 2 and parts[0] != "max":
                quota = int(parts[0])
                period = int(parts[1])
                if quota > 0 and period > 0:
                    return max(1, math.ceil(quota / period))
    except (OSError, ValueError):
        pass

    cgroup_v1_quota = Path("/sys/fs/cgroup/cpu/cpu.cfs_quota_us")
    cgroup_v1_period = Path("/sys/fs/cgroup/cpu/cpu.cfs_period_us")
    try:
        if cgroup_v1_quota.is_file() and cgroup_v1_period.is_file():
            quota = int(cgroup_v1_quota.read_text(encoding="utf-8").strip())
            period = int(cgroup_v1_period.read_text(encoding="utf-8").strip())
            if quota > 0 and period > 0:
                return max(1, math.ceil(quota / period))
    except (OSError, ValueError):
        pass
    return None


def _detect_bcrypt_max_workers() -> int:
    raw_override = os.getenv("BCRYPT_MAX_WORKERS")
    if raw_override is not None and raw_override.strip():
        try:
            parsed = int(raw_override.strip())
            if parsed >= 1:
                return parsed
        except ValueError:
            pass

    if hasattr(os, "sched_getaffinity"):
        try:
            affinity_cpus = len(os.sched_getaffinity(0))
        except OSError:
            affinity_cpus = os.cpu_count() or 1
    else:
        affinity_cpus = os.cpu_count() or 1

    effective_cpus = max(1, affinity_cpus)
    cgroup_cpus = _detect_cgroup_cpu_limit()
    if cgroup_cpus is not None:
        effective_cpus = min(effective_cpus, cgroup_cpus)
    return max(2, effective_cpus)


def _parse_non_negative_int_env(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        parsed = int(raw.strip())
        if parsed >= 0:
            return parsed
    except ValueError:
        pass
    return default


BCRYPT_MAX_WORKERS: int = _detect_bcrypt_max_workers()
BCRYPT_MAX_QUEUE_SIZE: int = _parse_non_negative_int_env(
    "BCRYPT_MAX_QUEUE_SIZE",
    DEFAULT_BCRYPT_MAX_QUEUE_SIZE,
)


@dataclass
class _PasswordPoolBucket:
    executor: ThreadPoolExecutor
    max_workers: int
    in_flight: int = 0


_password_pool_lock = threading.Lock()
_password_pool_bucket: _PasswordPoolBucket | None = None


def _ensure_password_bucket_locked() -> tuple[
    _PasswordPoolBucket, ThreadPoolExecutor | None
]:
    global _password_pool_bucket
    desired_workers = max(1, int(BCRYPT_MAX_WORKERS))
    stale_executor: ThreadPoolExecutor | None = None

    if (
        _password_pool_bucket is not None
        and _password_pool_bucket.max_workers != desired_workers
        and _password_pool_bucket.in_flight == 0
    ):
        stale_executor = _password_pool_bucket.executor
        _password_pool_bucket = None

    if _password_pool_bucket is None:
        _password_pool_bucket = _PasswordPoolBucket(
            executor=ThreadPoolExecutor(
                max_workers=desired_workers,
                thread_name_prefix=BCRYPT_THREAD_NAME_PREFIX,
            ),
            max_workers=desired_workers,
        )
    return _password_pool_bucket, stale_executor


def start_password_executor() -> ThreadPoolExecutor:
    with _password_pool_lock:
        bucket, stale_executor = _ensure_password_bucket_locked()
        executor = bucket.executor
    if stale_executor is not None:
        stale_executor.shutdown(wait=False, cancel_futures=False)
    return executor


def shutdown_password_executor(*, wait: bool = True) -> None:
    global _password_pool_bucket
    with _password_pool_lock:
        bucket = _password_pool_bucket
        _password_pool_bucket = None
    if bucket is not None:
        bucket.executor.shutdown(wait=wait, cancel_futures=False)


def get_password_pool_stats() -> dict[str, int]:
    with _password_pool_lock:
        bucket = _password_pool_bucket
        max_workers = (
            bucket.max_workers
            if bucket is not None
            else max(1, int(BCRYPT_MAX_WORKERS))
        )
        in_flight = bucket.in_flight if bucket is not None else 0
        max_queue = max(0, int(BCRYPT_MAX_QUEUE_SIZE))
        return {
            "active_executor": 1 if bucket is not None else 0,
            "max_workers": max_workers,
            "max_queue_size": max_queue,
            "in_flight": in_flight,
            "queued": max(0, in_flight - max_workers),
        }


atexit.register(shutdown_password_executor)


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
oauth2_scheme_optional = OAuth2PasswordBearer(
    tokenUrl="/auth/token",
    auto_error=False,
)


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


async def _run_in_password_pool(
    func: Callable[_P, _T],
    *args: _P.args,
    **kwargs: _P.kwargs,
) -> _T:
    with _password_pool_lock:
        bucket, stale_executor = _ensure_password_bucket_locked()
        max_queue = max(0, int(BCRYPT_MAX_QUEUE_SIZE))
        if bucket.in_flight >= bucket.max_workers + max_queue:
            if stale_executor is not None:
                stale_executor.shutdown(wait=False, cancel_futures=False)
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Authentication service busy, please retry shortly",
                headers={"Retry-After": "1"},
            )
        future: Future[_T] = bucket.executor.submit(func, *args, **kwargs)
        bucket.in_flight += 1

    if stale_executor is not None:
        stale_executor.shutdown(wait=False, cancel_futures=False)

    def _release_slot(_fut: Future[_T]) -> None:
        with _password_pool_lock:
            bucket.in_flight = max(0, bucket.in_flight - 1)

    future.add_done_callback(_release_slot)
    wrapped = asyncio.wrap_future(future)
    try:
        return await wrapped
    except asyncio.CancelledError:
        future.cancel()
        raise


async def verify_password_async(plain_password: str, hashed_password: str) -> bool:
    return await _run_in_password_pool(
        verify_password,
        plain_password,
        hashed_password,
    )


async def get_password_hash_async(
    password: str,
    *,
    hash_fn: Callable[[str], str] | None = None,
) -> str:
    target_fn = hash_fn if hash_fn is not None else get_password_hash
    return await _run_in_password_pool(target_fn, password)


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
AsyncAuthContext = models.User | schemas.TokenData


def _credentials_exception() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )


def decode_access_token(token: str) -> schemas.TokenData:
    credentials_exception = _credentials_exception()
    try:
        payload = jwt.decode(token, get_jwt_secret(), algorithms=[ALGORITHM])
        username: str | None = payload.get("sub")
        if username is None:
            raise credentials_exception
        raw_user_id = payload.get("user_id")
        raw_is_manager = payload.get("is_manager")
        return schemas.TokenData(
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


def load_current_user(db: Session, username: str | None) -> models.User:
    if username is None:
        raise _credentials_exception()
    user = db.scalars(
        select(models.User).where(models.User.username == username)
    ).first()
    if user is None:
        raise _credentials_exception()
    _ = (user.id, user.username, user.hashed_password, user.is_manager)
    db.expunge(user)
    return user


def get_current_user(
    token: Annotated[str, Depends(oauth2_scheme)],
    db: Annotated[Session, Depends(database.get_db)],
) -> models.User:
    token_data = decode_access_token(token)
    return load_current_user(db, token_data.username)


async def get_async_auth_context(
    request: Request,
    token: Annotated[str | None, Depends(oauth2_scheme_optional)],
) -> AsyncAuthContext:
    app_obj = request.scope.get("app")
    if app_obj is not None:
        overrides: dict[Any, Callable[..., Any]] = getattr(
            app_obj, "dependency_overrides", {}
        )
        override = overrides.get(get_current_user)
        if override is not None:
            resolved = override()
            if inspect.isawaitable(resolved):
                resolved = await resolved
            elif isinstance(resolved, Iterator):
                user_gen: models.User = next(resolved)
                return user_gen
            user_direct: models.User = resolved
            return user_direct

    if not token:
        token = await oauth2_scheme(request)
    if not token:
        raise _credentials_exception()
    return decode_access_token(token)


def resolve_current_user(db: Session, auth_ctx: AsyncAuthContext) -> models.User:
    if isinstance(auth_ctx, models.User):
        return auth_ctx
    return load_current_user(db, auth_ctx.username)
