import os
import sys
import tempfile
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from tests.harness import (  # noqa: E402
    CONFIGURED_DATABASE_URL_ENV,
    build_test_engine,
    override_app_db,
    reset_test_database,
)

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
from sqlalchemy.orm import sessionmaker  # noqa: E402

from app import database as database_module  # noqa: E402
from app import models  # noqa: E402
from app.auth import get_password_hash  # noqa: E402
from app.database import Base  # noqa: E402
from app.main import app  # noqa: E402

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
        database_module.SessionLocal = prev_session_local
        if prev_bind is not None:
            prev_session_local.configure(bind=prev_bind)


def _cleanup_test_tables(session) -> None:
    session.rollback()
    session.query(models.OrderItem).delete()
    session.query(models.Order).delete()
    session.query(models.Product).delete()
    session.query(models.SalesReport).delete()
    session.query(models.User).filter(
        ~models.User.username.in_(["manager", "staff"])
    ).delete(synchronize_session=False)
    session.commit()


@pytest.fixture
def db_session():
    session = TestingSessionLocal()
    _cleanup_test_tables(session)
    _ensure_default_users()
    try:
        yield session
    finally:
        session.rollback()
        session.query(models.SalesReport).delete()
        session.query(models.OrderItem).delete()
        session.query(models.Order).delete()
        session.query(models.SalesReport).delete()
        session.query(models.Product).delete()
        session.query(models.SalesReport).delete()
        session.query(models.User).filter(
            ~models.User.username.in_(["manager", "staff"])
        ).delete(synchronize_session=False)
        session.commit()
        session.close()


@pytest.fixture
def client():
    _ensure_default_users()
    with override_app_db(app, TestingSessionLocal):
        with TestClient(app) as c:
            yield c
