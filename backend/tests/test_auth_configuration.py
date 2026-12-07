import importlib
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.auth import ConfigurationError, get_jwt_secret

BACKEND_DIR = Path(__file__).resolve().parents[1]


def test_missing_jwt_secret_raises_configuration_error(monkeypatch):
    """Refuses startup/execution when JWT_SECRET is unset."""
    monkeypatch.delenv("JWT_SECRET", raising=False)
    with pytest.raises(RuntimeError) as exc_info:
        get_jwt_secret()
    assert issubclass(ConfigurationError, RuntimeError)
    assert issubclass(ConfigurationError, ValueError)
    assert isinstance(exc_info.value, ConfigurationError)
    assert "missing or blank" in str(exc_info.value)


def test_empty_jwt_secret_raises_configuration_error(monkeypatch):
    """Refuses startup/execution when JWT_SECRET is empty string."""
    monkeypatch.setenv("JWT_SECRET", "")
    with pytest.raises(ConfigurationError) as exc_info:
        get_jwt_secret()
    assert "missing or blank" in str(exc_info.value)


def test_whitespace_jwt_secret_raises_configuration_error(monkeypatch):
    """Refuses startup/execution when JWT_SECRET is blank/whitespace."""
    monkeypatch.setenv("JWT_SECRET", "   \t\n  ")
    with pytest.raises(ConfigurationError) as exc_info:
        get_jwt_secret()
    assert "missing or blank" in str(exc_info.value)


def test_dev_secret_key_fallback_is_rejected_as_insecure(monkeypatch):
    """Rejects static fallback string dev_secret_key as insecure."""
    monkeypatch.setenv("JWT_SECRET", "dev_secret_key")
    with pytest.raises(ConfigurationError) as exc_info:
        get_jwt_secret()
    assert "insecure" in str(exc_info.value).lower()
    # Guardrail: secret key must not be leaked in exception message
    assert "dev_secret_key" not in str(exc_info.value)


def test_short_jwt_secret_rejected_as_insecure(monkeypatch):
    """Rejects secret that is too short."""
    monkeypatch.setenv("JWT_SECRET", "short")
    with pytest.raises(ConfigurationError) as exc_info:
        get_jwt_secret()
    assert "insecure" in str(exc_info.value).lower()
    assert "short" not in str(exc_info.value)


def test_valid_jwt_secret_accepted(monkeypatch):
    """Accepts valid strong secret."""
    monkeypatch.setenv("JWT_SECRET", "valid_secure_secret_12345")
    secret = get_jwt_secret()
    assert secret == "valid_secure_secret_12345"


def test_module_reload_fails_without_jwt_secret(monkeypatch):
    """App init raises a runtime configuration error when JWT_SECRET is unset."""
    monkeypatch.delenv("JWT_SECRET", raising=False)
    from app import auth

    with pytest.raises(RuntimeError):
        importlib.reload(auth)


def test_lifespan_startup_fails_without_jwt_secret(monkeypatch):
    """Entering TestClient(app) without JWT_SECRET raises auth.ConfigurationError."""
    monkeypatch.delenv("JWT_SECRET", raising=False)
    from app import auth
    from app.main import app

    with pytest.raises(auth.ConfigurationError) as exc_info:
        with TestClient(app):
            pass
    assert "missing or blank" in str(exc_info.value)


def test_import_app_main_emits_no_deprecation_warnings():
    """Importing app.main under -W error::DeprecationWarning succeeds cleanly."""
    script = """
import os
import warnings

os.environ["JWT_SECRET"] = "strict-deprecation-check-secret-key"
os.environ["DATABASE_URL"] = "sqlite:///:memory:"

with warnings.catch_warnings():
    warnings.filterwarnings(
        "ignore", category=DeprecationWarning, module=r"passlib\\..*"
    )
    import app.main
    from fastapi.testclient import TestClient

    with TestClient(app.main.app):
        pass
"""
    result = subprocess.run(
        [sys.executable, "-W", "error::DeprecationWarning", "-c", script],
        cwd=str(BACKEND_DIR),
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, (
        f"Subprocess failed with code {result.returncode}:\n"
        f"STDOUT:\n{result.stdout}\nSTDERR:\n{result.stderr}"
    )
