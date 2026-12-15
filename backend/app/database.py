import importlib.util
import os
from collections.abc import Callable, Generator, Iterator
from contextlib import contextmanager
from typing import Any

from fastapi import Request
from sqlalchemy import create_engine, event
from sqlalchemy.engine import Engine
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.config import (
    PRODUCTION_MIN_SECRET_LENGTH as PRODUCTION_MIN_SECRET_LENGTH,
)
from app.config import (
    PRODUCTION_PLACEHOLDER_MARKERS as PRODUCTION_PLACEHOLDER_MARKERS,
)
from app.config import (
    has_production_placeholder,
    validate_production_jwt_secret,
)
from app.config import (
    is_production_env as is_production_env,
)


class DatabaseConfigurationError(RuntimeError, ValueError):
    """Raised when database or runtime configuration is missing or insecure."""

    pass


def validate_database_config() -> tuple[str, str | None]:
    raw_db_url = os.getenv("DATABASE_URL")
    instance_socket = os.getenv("INSTANCE_UNIX_SOCKET")

    if is_production_env():
        jwt_secret = os.getenv("JWT_SECRET")
        if jwt_secret is not None:
            validate_production_jwt_secret(jwt_secret, DatabaseConfigurationError)

        if raw_db_url is None or not raw_db_url.strip():
            raise DatabaseConfigurationError(
                "DATABASE_URL environment variable is required in production."
            )
        db_url = raw_db_url.strip()
        if db_url == "sqlite:///./dev.db" or has_production_placeholder(db_url):
            raise DatabaseConfigurationError(
                "DATABASE_URL environment variable uses an unconfigured placeholder "
                "or local dev database in production."
            )

        if instance_socket is not None:
            stripped_socket = instance_socket.strip()
            lower_socket = stripped_socket.lower()
            if (
                not stripped_socket
                or "your_" in lower_socket
                or "your-" in lower_socket
                or has_production_placeholder(stripped_socket)
            ):
                raise DatabaseConfigurationError(
                    "INSTANCE_UNIX_SOCKET environment variable is blank or uses "
                    "an unconfigured placeholder value in production."
                )
            instance_socket = stripped_socket
        return db_url, instance_socket

    # Fallback to SQLite for quick local runs if DATABASE_URL is not provided
    db_url = (raw_db_url or "").strip() or "sqlite:///./dev.db"
    return db_url, instance_socket


def _normalize_database_url(db_url: str, instance_socket: str | None = None) -> str:
    if db_url.startswith("postgres://"):
        db_url = db_url.replace("postgres://", "postgresql+psycopg2://", 1)
    elif db_url.startswith("postgresql://"):
        if importlib.util.find_spec("psycopg") is None:
            db_url = db_url.replace("postgresql://", "postgresql+psycopg2://", 1)

    # If using Cloud SQL unix socket on Cloud Run (Postgres), rewrite host
    if instance_socket and db_url.startswith("postgresql"):
        db_url = db_url.replace("localhost", f"/cloudsql/{instance_socket}")
    return db_url


DEFAULT_DB_POOL_SIZE = 20
DEFAULT_DB_MAX_OVERFLOW = 20
DEFAULT_DB_POOL_TIMEOUT = 15
DEFAULT_DB_POOL_RECYCLE = 1800
DEFAULT_DB_POOL_PRE_PING = True

_TRUE_ENV_VALUES = frozenset({"1", "true", "yes", "on"})
_FALSE_ENV_VALUES = frozenset({"0", "false", "no", "off"})


def _parse_int_env(name: str, default: int, *, min_value: int = 0) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    stripped = raw.strip()
    try:
        value = int(stripped)
    except ValueError as exc:
        raise DatabaseConfigurationError(
            f"{name} environment variable must be an integer >= {min_value}."
        ) from exc
    if value < min_value:
        raise DatabaseConfigurationError(
            f"{name} environment variable must be an integer >= {min_value}."
        )
    return value


def _parse_bool_env(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    lowered = raw.strip().lower()
    if lowered in _TRUE_ENV_VALUES:
        return True
    if lowered in _FALSE_ENV_VALUES:
        return False
    raise DatabaseConfigurationError(
        f"{name} environment variable must be a boolean ('true' or 'false')."
    )


def _build_engine_kwargs(db_url: str) -> dict[str, Any]:
    is_sqlite = db_url.startswith("sqlite")
    engine_connect_args: dict[str, Any] = {}
    if is_sqlite:
        engine_connect_args = {"check_same_thread": False}

    engine_kwargs: dict[str, Any] = {
        "pool_pre_ping": _parse_bool_env("DB_POOL_PRE_PING", DEFAULT_DB_POOL_PRE_PING),
        "connect_args": engine_connect_args,
    }
    if not is_sqlite:
        engine_kwargs.update(
            {
                "pool_size": _parse_int_env(
                    "DB_POOL_SIZE", DEFAULT_DB_POOL_SIZE, min_value=1
                ),
                "max_overflow": _parse_int_env(
                    "DB_MAX_OVERFLOW", DEFAULT_DB_MAX_OVERFLOW, min_value=0
                ),
                "pool_timeout": _parse_int_env(
                    "DB_POOL_TIMEOUT", DEFAULT_DB_POOL_TIMEOUT, min_value=1
                ),
                "pool_recycle": _parse_int_env(
                    "DB_POOL_RECYCLE", DEFAULT_DB_POOL_RECYCLE, min_value=0
                ),
            }
        )
    if db_url.startswith("postgresql+psycopg2"):
        engine_kwargs["executemany_mode"] = "values_plus_batch"
    return engine_kwargs


SQLITE_BUSY_TIMEOUT_MS = 5000


def _is_file_backed_sqlite(target_engine: Engine) -> bool:
    if target_engine.dialect.name != "sqlite":
        return False
    db_name = target_engine.url.database
    return bool(
        db_name and db_name != ":memory:" and not db_name.startswith("file::memory:")
    )


def _set_sqlite_foreign_keys(dbapi_connection: Any, *_args: Any) -> None:
    cursor = dbapi_connection.cursor()
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.close()


def _set_sqlite_file_pragmas(dbapi_connection: Any, *_args: Any) -> None:
    cursor = dbapi_connection.cursor()
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.execute("PRAGMA journal_mode=WAL")
    cursor.execute(f"PRAGMA busy_timeout={SQLITE_BUSY_TIMEOUT_MS}")
    cursor.close()


def enable_sqlite_foreign_keys(target_engine: Engine) -> Engine:
    if target_engine.dialect.name == "sqlite":
        if _is_file_backed_sqlite(target_engine):
            if not event.contains(target_engine, "connect", _set_sqlite_file_pragmas):
                event.listen(target_engine, "connect", _set_sqlite_file_pragmas)
        elif not event.contains(target_engine, "connect", _set_sqlite_foreign_keys):
            event.listen(target_engine, "connect", _set_sqlite_foreign_keys)
        if not event.contains(target_engine, "checkout", _set_sqlite_foreign_keys):
            event.listen(target_engine, "checkout", _set_sqlite_foreign_keys)
    return target_engine


DATABASE_URL, INSTANCE_SOCKET = validate_database_config()
DATABASE_URL = _normalize_database_url(DATABASE_URL, INSTANCE_SOCKET)

engine_kwargs = _build_engine_kwargs(DATABASE_URL)
connect_args: dict[str, Any] = engine_kwargs["connect_args"]

# Create the SQLAlchemy engine
engine = enable_sqlite_foreign_keys(create_engine(DATABASE_URL, **engine_kwargs))

# Session factory
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


# Base class for models
class Base(DeclarativeBase):
    pass


# Dependency to provide a DB session to FastAPI routes
def get_db() -> Generator[Session, None, None]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


@contextmanager
def session_scope(
    request: Request | None = None,
    *,
    app: Any = None,
) -> Generator[Session, None, None]:
    """Open a short-lived DB session on the current worker thread.

    Uses `SessionLocal()` in normal execution while honoring FastAPI
    `app.dependency_overrides[get_db]` when tests override `get_db`.
    """
    override: Callable[[], Any] | None = None
    app_obj = app
    if app_obj is None and request is not None:
        app_obj = request.scope.get("app")
    if app_obj is not None:
        overrides: dict[Any, Callable[[], Any]] = getattr(
            app_obj, "dependency_overrides", {}
        )
        override = overrides.get(get_db)

    if override is not None:
        resolved = override()
        if isinstance(resolved, Iterator):
            db_gen: Session = next(resolved)
            try:
                yield db_gen
            except Exception:
                db_gen.rollback()
                raise
            finally:
                try:
                    next(resolved)
                except StopIteration:
                    pass
        else:
            db_direct: Session = resolved
            try:
                yield db_direct
            except Exception:
                db_direct.rollback()
                raise
        return

    db = SessionLocal()
    try:
        yield db
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()
