import builtins
import subprocess
import sys
from pathlib import Path
from types import ModuleType

import pytest

from app import auth, config, database

BACKEND_DIR = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize(
    ("env_vars", "expected"),
    [
        ({}, False),
        ({"APP_ENV": ""}, False),
        ({"APP_ENV": "development"}, False),
        ({"APP_ENV": "staging", "K_SERVICE": "   "}, False),
        ({"APP_ENV": "production"}, True),
        ({"APP_ENV": "  PRODUCTION  "}, True),
        ({"K_SERVICE": "coffee-backend"}, True),
        ({"APP_ENV": "development", "K_SERVICE": "coffee-backend"}, True),
    ],
)
def test_is_production_env(monkeypatch, env_vars, expected):
    monkeypatch.delenv("APP_ENV", raising=False)
    monkeypatch.delenv("K_SERVICE", raising=False)
    for key, value in env_vars.items():
        monkeypatch.setenv(key, value)

    assert config.is_production_env() is expected


@pytest.mark.parametrize("marker", config.PRODUCTION_PLACEHOLDER_MARKERS)
def test_has_production_placeholder_matches_all_markers_case_insensitively(marker):
    assert config.has_production_placeholder(f"prefix-{marker.upper()}-suffix") is True


@pytest.mark.parametrize(
    "value",
    [
        "",
        "strong-production-jwt-signing-key-0123456789",
        "postgresql://postgres:s3cur3-p4ss-987654@localhost:5432/coffee",
        "prod-coffee-123:us-central1:coffee-db",
    ],
)
def test_has_production_placeholder_allows_safe_values(value):
    assert config.has_production_placeholder(value) is False


@pytest.mark.parametrize(
    ("secret", "expected_fragment"),
    [
        (None, "missing or blank"),
        ("", "missing or blank"),
        ("   \t\n  ", "missing or blank"),
        ("replace-me-with-a-very-long-production-secret-12345", "placeholder"),
        ("LOCAL-DEV-SECRET-NOT-FOR-PRODUCTION", "placeholder"),
        ("a" * (config.PRODUCTION_MIN_SECRET_LENGTH - 1), "minimum length is 32"),
    ],
)
@pytest.mark.parametrize(
    "error_cls",
    [auth.ConfigurationError, database.DatabaseConfigurationError],
)
def test_validate_production_jwt_secret_rejects_invalid_values(
    secret, expected_fragment, error_cls
):
    with pytest.raises(error_cls) as exc_info:
        config.validate_production_jwt_secret(secret, error_cls)

    message = str(exc_info.value)
    assert expected_fragment in message
    if secret and secret.strip():
        assert secret.strip() not in message


def test_validate_production_jwt_secret_accepts_strong_secret_and_strips_whitespace():
    secret = "  strong-production-jwt-signing-key-0123456789  "
    assert (
        config.validate_production_jwt_secret(secret, auth.ConfigurationError)
        == "strong-production-jwt-signing-key-0123456789"
    )


def test_load_local_dotenv_skips_in_production(monkeypatch):
    called = False

    def fake_load_dotenv() -> bool:
        nonlocal called
        called = True
        return True

    fake_dotenv = ModuleType("dotenv")
    fake_dotenv.load_dotenv = fake_load_dotenv  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "dotenv", fake_dotenv)
    monkeypatch.setenv("APP_ENV", "production")

    config.load_local_dotenv()
    assert called is False


def test_load_local_dotenv_runs_in_non_production(monkeypatch):
    called = False

    def fake_load_dotenv() -> bool:
        nonlocal called
        called = True
        return True

    fake_dotenv = ModuleType("dotenv")
    fake_dotenv.load_dotenv = fake_load_dotenv  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "dotenv", fake_dotenv)
    monkeypatch.delenv("APP_ENV", raising=False)
    monkeypatch.delenv("K_SERVICE", raising=False)

    config.load_local_dotenv()
    assert called is True


def test_load_local_dotenv_handles_missing_dotenv_package(monkeypatch):
    monkeypatch.delenv("APP_ENV", raising=False)
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.delitem(sys.modules, "dotenv", raising=False)

    real_import = builtins.__import__

    def fake_import(name, *args, **kwargs):
        if name == "dotenv":
            raise ImportError("No module named 'dotenv'")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", fake_import)

    # Should not raise when python-dotenv is absent
    config.load_local_dotenv()


def test_auth_and_database_share_config_symbols():
    assert auth.is_production_env is config.is_production_env
    assert database.is_production_env is config.is_production_env
    assert auth.PRODUCTION_PLACEHOLDER_MARKERS is config.PRODUCTION_PLACEHOLDER_MARKERS
    assert (
        database.PRODUCTION_PLACEHOLDER_MARKERS is config.PRODUCTION_PLACEHOLDER_MARKERS
    )
    assert auth.PRODUCTION_MIN_SECRET_LENGTH == config.PRODUCTION_MIN_SECRET_LENGTH
    assert database.PRODUCTION_MIN_SECRET_LENGTH == config.PRODUCTION_MIN_SECRET_LENGTH


def test_database_skips_unset_jwt_secret_in_production(monkeypatch):
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.delenv("JWT_SECRET", raising=False)
    monkeypatch.setenv(
        "DATABASE_URL",
        "postgresql://postgres:strong-prod-db-pass-987654@localhost:5432/coffee",
    )
    monkeypatch.delenv("INSTANCE_UNIX_SOCKET", raising=False)

    db_url, socket = database.validate_database_config()
    assert db_url.startswith("postgresql://")
    assert socket is None


def test_non_production_startup_runs_load_dotenv_once():
    script = """
import sys
from types import ModuleType

calls = 0
def fake_load_dotenv():
    global calls
    calls += 1
    return False

fake_dotenv = ModuleType("dotenv")
fake_dotenv.load_dotenv = fake_load_dotenv
sys.modules["dotenv"] = fake_dotenv

import app.database
import app.auth

assert calls == 1, f"Expected load_dotenv to run once, ran {calls} times"
"""
    res = subprocess.run(
        [sys.executable, "-c", script],
        cwd=str(BACKEND_DIR),
        env={
            "PATH": "/usr/bin:/bin",
            "PYTHONPATH": str(BACKEND_DIR),
            "JWT_SECRET": "local-dev-jwt-secret-key-12345",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, res.stderr
