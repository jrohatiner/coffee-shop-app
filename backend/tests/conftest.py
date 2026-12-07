import os
import sys
import tempfile
from pathlib import Path
from typing import Any

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

CONFIGURED_DATABASE_URL_ENV = "_COFFEE_CONFIGURED_DATABASE_URL"
if CONFIGURED_DATABASE_URL_ENV not in os.environ:
    os.environ[CONFIGURED_DATABASE_URL_ENV] = (
        os.environ.get("DATABASE_URL") or ""
    ).strip()

_EXTERNAL_DATABASE_URL = os.environ[CONFIGURED_DATABASE_URL_ENV] or None

_CONFTEST_DB_PATH: str | None = None
if _EXTERNAL_DATABASE_URL is None:
    _CONFTEST_DB_FD, _CONFTEST_DB_PATH = tempfile.mkstemp(suffix=".db")
    os.close(_CONFTEST_DB_FD)
    os.environ["DATABASE_URL"] = f"sqlite:///{_CONFTEST_DB_PATH}"
else:
    os.environ["DATABASE_URL"] = _EXTERNAL_DATABASE_URL

# Ensure a secure JWT secret is set for the test session
os.environ["JWT_SECRET"] = "super-secret-test-key-for-auth-tests"

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine, inspect, text  # noqa: E402
from sqlalchemy.engine import Engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

from app import database as database_module  # noqa: E402
from app import models  # noqa: E402
from app.auth import get_password_hash  # noqa: E402
from app.database import Base, get_db  # noqa: E402
from app.main import app, ensure_indexes  # noqa: E402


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
            ensure_indexes(bind_engine=conn)
            conn.execute(
                text(
                    "TRUNCATE TABLE order_items, orders, products, "
                    "sales_reports, users RESTART IDENTITY CASCADE"
                )
            )
    else:
        with target_engine.begin() as conn:
            if drop_on_sqlite:
                Base.metadata.drop_all(bind=conn)
            Base.metadata.create_all(bind=conn)
            ensure_indexes(bind_engine=conn)


_FALLBACK_CONFTEST_URL = (
    f"sqlite:///{_CONFTEST_DB_PATH}" if _CONFTEST_DB_PATH else "sqlite:///:memory:"
)
TEST_DATABASE_URL = database_module._normalize_database_url(
    _EXTERNAL_DATABASE_URL or _FALLBACK_CONFTEST_URL
)
test_engine = build_test_engine(_FALLBACK_CONFTEST_URL)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=test_engine)

_MANAGER_HASH = get_password_hash("manager123")
_STAFF_HASH = get_password_hash("staff123")


def _ensure_default_users() -> None:
    db = TestingSessionLocal()
    try:
        changed = False
        if not db.query(models.User).filter_by(username="manager").first():
            db.add(
                models.User(
                    username="manager",
                    hashed_password=_MANAGER_HASH,
                    is_manager=True,
                )
            )
            changed = True
        if not db.query(models.User).filter_by(username="staff").first():
            db.add(
                models.User(
                    username="staff",
                    hashed_password=_STAFF_HASH,
                    is_manager=False,
                )
            )
            changed = True
        if changed:
            db.commit()
    finally:
        db.close()


def override_get_db():
    db = TestingSessionLocal()
    try:
        yield db
    finally:
        db.close()


@pytest.fixture(scope="session", autouse=True)
def setup_test_db():
    reset_test_database(test_engine)
    _ensure_default_users()
    yield
    if test_engine.dialect.name != "postgresql":
        Base.metadata.drop_all(bind=test_engine)
    test_engine.dispose()
    if _CONFTEST_DB_PATH and os.path.exists(_CONFTEST_DB_PATH):
        try:
            os.remove(_CONFTEST_DB_PATH)
        except OSError:
            pass


@pytest.fixture(autouse=True)
def _preserve_database_bindings():
    prev_engine = database_module.engine
    prev_session_local = database_module.SessionLocal
    prev_bind = (
        prev_session_local.kw.get("bind") if hasattr(prev_session_local, "kw") else None
    )
    try:
        yield
    finally:
        database_module.engine = prev_engine
        if database_module.SessionLocal is prev_session_local and prev_bind is not None:
            database_module.SessionLocal.configure(bind=prev_bind)


@pytest.fixture
def db_session():
    _ensure_default_users()
    session = TestingSessionLocal()
    try:
        yield session
    finally:
        session.rollback()
        session.query(models.SalesReport).delete()
        session.query(models.OrderItem).delete()
        session.query(models.Order).delete()
        session.query(models.Product).delete()
        session.query(models.User).filter(
            ~models.User.username.in_(["manager", "staff"])
        ).delete(synchronize_session=False)
        session.commit()
        session.close()


@pytest.fixture
def client():
    _ensure_default_users()
    had_prev = get_db in app.dependency_overrides
    prev_override = app.dependency_overrides.get(get_db)
    app.dependency_overrides[get_db] = override_get_db
    try:
        with TestClient(app) as c:
            yield c
    finally:
        if had_prev and prev_override is not None:
            app.dependency_overrides[get_db] = prev_override
        else:
            app.dependency_overrides.pop(get_db, None)
