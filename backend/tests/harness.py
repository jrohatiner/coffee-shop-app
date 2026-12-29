from __future__ import annotations

import os
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from sqlalchemy import create_engine, event, inspect, text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

if TYPE_CHECKING:
    from fastapi import FastAPI

    from app import models

CONFIGURED_DATABASE_URL_ENV = "_COFFEE_CONFIGURED_DATABASE_URL"

_PASSWORD_HASH_CACHE: dict[str, str] = {}


def get_configured_database_url() -> str | None:
    if CONFIGURED_DATABASE_URL_ENV in os.environ:
        val = os.environ[CONFIGURED_DATABASE_URL_ENV].strip()
        return val or None
    val = (os.environ.get("DATABASE_URL") or "").strip()
    return val or None


def build_test_engine(
    fallback_sqlite_url: str,
    *,
    sqlite_connect_args: dict[str, Any] | None = None,
    **extra_engine_kwargs: Any,
) -> Engine:
    from app import database as database_module

    configured_url = get_configured_database_url()
    raw_url = configured_url or fallback_sqlite_url
    normalized_url = database_module._normalize_database_url(raw_url)
    kwargs = database_module._build_engine_kwargs(normalized_url)
    if normalized_url.startswith("sqlite") and sqlite_connect_args:
        kwargs["connect_args"] = {
            **kwargs.get("connect_args", {}),
            **sqlite_connect_args,
        }
    if not normalized_url.startswith("sqlite"):
        if extra_engine_kwargs.get("poolclass") is StaticPool:
            extra_engine_kwargs = {
                k: v for k, v in extra_engine_kwargs.items() if k != "poolclass"
            }
    kwargs.update(extra_engine_kwargs)
    eng = create_engine(normalized_url, **kwargs)
    return database_module.enable_sqlite_foreign_keys(eng)


def reset_test_database(
    target_engine: Engine,
    *,
    drop_on_sqlite: bool = True,
) -> None:
    from app import sales_rollups
    from app.database import Base
    from app.main import ensure_indexes

    sales_rollups.reset_sales_rollups_initialized(target_engine)

    if target_engine.dialect.name == "postgresql":
        with target_engine.begin() as conn:
            inspector = inspect(conn)
            if "order_items" in inspector.get_table_names():
                cols = {c["name"]: c for c in inspector.get_columns("order_items")}
                fks = inspector.get_foreign_keys("order_items")
                product_fk_set_null = False
                for fk in fks:
                    fk_opts = fk.get("options")
                    ondelete_val = str(fk_opts.get("ondelete") or "") if fk_opts else ""
                    if (
                        fk.get("referred_table") == "products"
                        and ondelete_val.upper() == "SET NULL"
                    ):
                        product_fk_set_null = True
                        break
                product_col = cols.get("product_id")
                product_id_nullable = bool(product_col and product_col.get("nullable"))
                if not product_id_nullable or not product_fk_set_null:
                    Base.metadata.drop_all(bind=conn)
            Base.metadata.create_all(bind=conn)
            conn.execute(
                text(
                    "TRUNCATE TABLE order_items, orders, products, "
                    "sales_reports, sales_rollup_outbox, users "
                    "RESTART IDENTITY CASCADE"
                )
            )
        ensure_indexes(bind_engine=target_engine)
    else:
        with target_engine.begin() as conn:
            if drop_on_sqlite:
                Base.metadata.drop_all(bind=conn)
            Base.metadata.create_all(bind=conn)
            ensure_indexes(bind_engine=conn)


@contextmanager
def isolated_sqlite_env(
    sqlite_url: str | os.PathLike[str] = "sqlite:///:memory:",
    *,
    sqlite_connect_args: dict[str, Any] | None = None,
    init_schema: bool = True,
    create_indexes: bool = True,
    expire_on_commit: bool = True,
    **extra_engine_kwargs: Any,
) -> Iterator[tuple[Engine, sessionmaker[Session]]]:
    from app import database as database_module

    if isinstance(sqlite_url, os.PathLike):
        resolved_url = f"sqlite:///{os.fspath(sqlite_url)}"
    else:
        resolved_url = sqlite_url
        if not resolved_url.startswith("sqlite"):
            raise ValueError(
                f"isolated_sqlite_env requires a sqlite URL, got: {resolved_url!r}"
            )

    connect_args: dict[str, Any] = {"check_same_thread": False}
    if sqlite_connect_args:
        connect_args.update(sqlite_connect_args)
    engine_kwargs: dict[str, Any] = {
        "connect_args": connect_args,
        **extra_engine_kwargs,
    }
    engine = database_module.enable_sqlite_foreign_keys(
        create_engine(resolved_url, **engine_kwargs)
    )
    try:
        if init_schema:
            from app.database import Base

            with engine.begin() as conn:
                Base.metadata.create_all(bind=conn)
                if create_indexes:
                    from app.main import ensure_indexes

                    ensure_indexes(bind_engine=conn)

        session_factory: sessionmaker[Session] = sessionmaker(
            autocommit=False,
            autoflush=False,
            expire_on_commit=expire_on_commit,
            bind=engine,
        )
        yield engine, session_factory
    finally:
        engine.dispose()


@contextmanager
def isolated_db_env(
    fallback_sqlite_url: str = "sqlite:///:memory:",
    *,
    sqlite_connect_args: dict[str, Any] | None = None,
    sqlite_wal: bool = False,
    sqlite_synchronous_normal: bool = False,
    sqlite_busy_timeout_ms: int | None = None,
    drop_on_sqlite: bool = True,
    drop_on_exit: bool = False,
    expire_on_commit: bool = True,
    **extra_engine_kwargs: Any,
) -> Iterator[tuple[Engine, sessionmaker[Session]]]:
    if sqlite_busy_timeout_ms is not None and sqlite_busy_timeout_ms < 0:
        raise ValueError("sqlite_busy_timeout_ms must be >= 0")

    engine = build_test_engine(
        fallback_sqlite_url,
        sqlite_connect_args=sqlite_connect_args,
        **extra_engine_kwargs,
    )
    if engine.dialect.name == "sqlite" and (
        sqlite_wal or sqlite_synchronous_normal or sqlite_busy_timeout_ms is not None
    ):

        @event.listens_for(engine, "connect")
        def _configure_sqlite_pragmas(
            dbapi_connection: Any, _connection_record: Any
        ) -> None:
            cursor = dbapi_connection.cursor()
            if sqlite_wal:
                cursor.execute("PRAGMA journal_mode=WAL")
            if sqlite_synchronous_normal:
                cursor.execute("PRAGMA synchronous=NORMAL")
            if sqlite_busy_timeout_ms is not None:
                cursor.execute(f"PRAGMA busy_timeout={int(sqlite_busy_timeout_ms)}")
            cursor.close()

    reset_test_database(engine, drop_on_sqlite=drop_on_sqlite)
    session_factory: sessionmaker[Session] = sessionmaker(
        autocommit=False,
        autoflush=False,
        expire_on_commit=expire_on_commit,
        bind=engine,
    )
    try:
        yield engine, session_factory
    finally:
        if drop_on_exit and engine.dialect.name != "postgresql":
            from app.database import Base

            Base.metadata.drop_all(bind=engine)
        engine.dispose()


@contextmanager
def override_app_dependency(
    target_app: FastAPI,
    dependency: Callable[..., Any],
    override: Callable[..., Any],
) -> Iterator[Callable[..., Any]]:
    had_prev = dependency in target_app.dependency_overrides
    prev_override = target_app.dependency_overrides.get(dependency)
    target_app.dependency_overrides[dependency] = override
    try:
        yield override
    finally:
        if had_prev and prev_override is not None:
            target_app.dependency_overrides[dependency] = prev_override
        else:
            target_app.dependency_overrides.pop(dependency, None)


@contextmanager
def override_app_db(
    target_app: FastAPI,
    session_factory: sessionmaker[Session] | Callable[[], Session],
) -> Iterator[Callable[[], Iterator[Session]]]:
    from app.database import get_db

    def _override_get_db() -> Iterator[Session]:
        db = session_factory()
        try:
            yield db
        finally:
            db.close()

    with override_app_dependency(target_app, get_db, _override_get_db):
        yield _override_get_db


@contextmanager
def bind_app_database(
    target_engine: Engine,
    session_factory: sessionmaker[Session] | None = None,
) -> Iterator[sessionmaker[Session]]:
    from app import database as database_module

    prev_engine = database_module.engine
    prev_session_local = database_module.SessionLocal
    prev_bind = (
        prev_session_local.kw.get("bind") if hasattr(prev_session_local, "kw") else None
    )
    database_module.engine = target_engine
    if session_factory is not None:
        database_module.SessionLocal = session_factory
        active_session_local = session_factory
    else:
        database_module.SessionLocal.configure(bind=target_engine)
        active_session_local = database_module.SessionLocal
    try:
        yield active_session_local
    finally:
        database_module.engine = prev_engine
        database_module.SessionLocal = prev_session_local
        if prev_bind is not None:
            prev_session_local.configure(bind=prev_bind)


def auth_headers(
    user_or_username: str | models.User = "manager",
    **extra_claims: Any,
) -> dict[str, str]:
    from app import auth

    username = (
        user_or_username
        if isinstance(user_or_username, str)
        else user_or_username.username
    )
    payload: dict[str, Any] = {"sub": username, **extra_claims}
    token = auth.create_access_token(payload)
    return {"Authorization": f"Bearer {token}"}


def naive_utc(
    year: int,
    month: int,
    day: int,
    hour: int = 0,
    minute: int = 0,
    second: int = 0,
    microsecond: int = 0,
) -> datetime:
    return datetime(
        year, month, day, hour, minute, second, microsecond, tzinfo=UTC
    ).replace(tzinfo=None)


def create_user(
    db_session: Session,
    username: str,
    *,
    password: str = "secret123",
    hashed_password: str | None = None,
    is_manager: bool = False,
) -> models.User:
    from app import auth, models

    if hashed_password is None:
        if password not in _PASSWORD_HASH_CACHE:
            _PASSWORD_HASH_CACHE[password] = auth.get_password_hash(password)
        hashed_password = _PASSWORD_HASH_CACHE[password]

    user = models.User(
        username=username,
        hashed_password=hashed_password,
        is_manager=is_manager,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)
    return user


__all__ = [
    "CONFIGURED_DATABASE_URL_ENV",
    "auth_headers",
    "bind_app_database",
    "build_test_engine",
    "create_user",
    "get_configured_database_url",
    "isolated_db_env",
    "isolated_sqlite_env",
    "naive_utc",
    "override_app_db",
    "override_app_dependency",
    "reset_test_database",
]
