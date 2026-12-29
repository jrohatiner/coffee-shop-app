import pytest
from sqlalchemy import create_engine
from sqlalchemy.pool import NullPool, StaticPool

from app.database import (
    DEFAULT_DB_MAX_OVERFLOW,
    DEFAULT_DB_POOL_PRE_PING,
    DEFAULT_DB_POOL_RECYCLE,
    DEFAULT_DB_POOL_SIZE,
    DEFAULT_DB_POOL_TIMEOUT,
    DatabaseConfigurationError,
    _build_engine_kwargs,
)

POOL_ENV_VARS = (
    "DB_POOL_SIZE",
    "DB_MAX_OVERFLOW",
    "DB_POOL_TIMEOUT",
    "DB_POOL_RECYCLE",
    "DB_POOL_PRE_PING",
)


def _clear_pool_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in POOL_ENV_VARS:
        monkeypatch.delenv(key, raising=False)


def test_build_engine_kwargs_postgres_defaults(monkeypatch: pytest.MonkeyPatch):
    _clear_pool_env(monkeypatch)

    kwargs = _build_engine_kwargs(
        "postgresql+psycopg2://postgres:secret@localhost:5432/coffee"
    )

    assert kwargs == {
        "pool_pre_ping": DEFAULT_DB_POOL_PRE_PING,
        "connect_args": {},
        "pool_size": DEFAULT_DB_POOL_SIZE,
        "max_overflow": DEFAULT_DB_MAX_OVERFLOW,
        "pool_timeout": DEFAULT_DB_POOL_TIMEOUT,
        "pool_recycle": DEFAULT_DB_POOL_RECYCLE,
        "executemany_mode": "values_plus_batch",
    }
    assert kwargs["pool_size"] == 20
    assert kwargs["max_overflow"] == 20
    assert kwargs["pool_timeout"] == 15
    assert kwargs["pool_recycle"] == 1800
    assert kwargs["pool_pre_ping"] is True


def test_build_engine_kwargs_postgres_env_overrides(monkeypatch: pytest.MonkeyPatch):
    _clear_pool_env(monkeypatch)
    monkeypatch.setenv("DB_POOL_SIZE", "12")
    monkeypatch.setenv("DB_MAX_OVERFLOW", "0")
    monkeypatch.setenv("DB_POOL_TIMEOUT", "30")
    monkeypatch.setenv("DB_POOL_RECYCLE", "0")
    monkeypatch.setenv("DB_POOL_PRE_PING", "false")

    kwargs = _build_engine_kwargs("postgresql://postgres:secret@localhost:5432/coffee")

    assert kwargs == {
        "pool_pre_ping": False,
        "connect_args": {},
        "pool_size": 12,
        "max_overflow": 0,
        "pool_timeout": 30,
        "pool_recycle": 0,
    }


@pytest.mark.parametrize(
    ("raw_value", "expected"),
    [
        ("true", True),
        ("TRUE", True),
        ("1", True),
        ("yes", True),
        ("on", True),
        ("false", False),
        ("FALSE", False),
        ("0", False),
        ("no", False),
        ("off", False),
        ("  false  ", False),
    ],
)
def test_build_engine_kwargs_pre_ping_boolean_parsing(
    monkeypatch: pytest.MonkeyPatch, raw_value: str, expected: bool
):
    _clear_pool_env(monkeypatch)
    monkeypatch.setenv("DB_POOL_PRE_PING", raw_value)

    kwargs = _build_engine_kwargs(
        "postgresql+psycopg2://postgres:secret@localhost:5432/coffee"
    )
    assert kwargs["pool_pre_ping"] is expected


@pytest.mark.parametrize(
    ("env_var", "bad_value"),
    [
        ("DB_POOL_SIZE", "0"),
        ("DB_POOL_SIZE", "-5"),
        ("DB_POOL_SIZE", "abc"),
        ("DB_POOL_SIZE", "12.5"),
        ("DB_MAX_OVERFLOW", "-1"),
        ("DB_MAX_OVERFLOW", "twenty"),
        ("DB_POOL_TIMEOUT", "0"),
        ("DB_POOL_TIMEOUT", "-10"),
        ("DB_POOL_TIMEOUT", "fast"),
        ("DB_POOL_RECYCLE", "-1"),
        ("DB_POOL_RECYCLE", "30m"),
        ("DB_POOL_PRE_PING", "maybe"),
        ("DB_POOL_PRE_PING", "2"),
    ],
)
def test_build_engine_kwargs_invalid_env_raises_database_configuration_error(
    monkeypatch: pytest.MonkeyPatch, env_var: str, bad_value: str
):
    _clear_pool_env(monkeypatch)
    monkeypatch.setenv(env_var, bad_value)

    with pytest.raises(DatabaseConfigurationError, match=env_var):
        _build_engine_kwargs(
            "postgresql+psycopg2://postgres:secret@localhost:5432/coffee"
        )


def test_build_engine_kwargs_excludes_queue_pool_options_for_sqlite(
    monkeypatch: pytest.MonkeyPatch,
):
    _clear_pool_env(monkeypatch)
    monkeypatch.setenv("DB_POOL_SIZE", "25")
    monkeypatch.setenv("DB_MAX_OVERFLOW", "15")
    monkeypatch.setenv("DB_POOL_TIMEOUT", "10")
    monkeypatch.setenv("DB_POOL_RECYCLE", "600")

    kwargs = _build_engine_kwargs("sqlite:///:memory:")

    assert kwargs == {
        "pool_pre_ping": True,
        "connect_args": {"check_same_thread": False},
    }
    assert "pool_size" not in kwargs
    assert "max_overflow" not in kwargs
    assert "pool_timeout" not in kwargs
    assert "pool_recycle" not in kwargs

    static_engine = create_engine("sqlite:///:memory:", poolclass=StaticPool, **kwargs)
    null_engine = create_engine("sqlite:///:memory:", poolclass=NullPool, **kwargs)
    static_engine.dispose()
    null_engine.dispose()
