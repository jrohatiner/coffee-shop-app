import logging
from typing import Any
from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from sqlalchemy import create_engine

from app import telemetry

_OTEL_ENV_VARS = (
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
    "OTEL_EXPORTER_OTLP_HEADERS",
    "OTEL_EXPORTER_OTLP_PROTOCOL",
    "OTEL_SERVICE_NAME",
    "OTEL_RESOURCE_ATTRIBUTES",
    "OTEL_PYTHON_LOG_LEVEL",
    "OTEL_SDK_DISABLED",
)


@pytest.fixture(autouse=True)
def _clean_telemetry_state(monkeypatch: pytest.MonkeyPatch) -> Any:
    telemetry.shutdown_telemetry()
    for var in _OTEL_ENV_VARS:
        monkeypatch.delenv(var, raising=False)
    yield
    telemetry.shutdown_telemetry()


def test_is_telemetry_enabled_false_when_endpoint_unset() -> None:
    assert telemetry.is_telemetry_enabled() is False


def test_is_telemetry_enabled_false_when_endpoint_blank(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "   ")
    assert telemetry.is_telemetry_enabled() is False


def test_is_telemetry_enabled_false_when_sdk_disabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "https://otlp-gateway-prod-us-east-0.grafana.net/otlp",
    )
    monkeypatch.setenv("OTEL_SDK_DISABLED", "true")
    assert telemetry.is_telemetry_enabled() is False


def test_init_telemetry_is_noop_when_endpoint_unset() -> None:
    app = FastAPI()
    engine = create_engine("sqlite:///:memory:")
    try:
        assert telemetry.init_telemetry(app, engine) is False
        assert telemetry._state is None
        # Repeated shutdown calls remain safe no-ops.
        telemetry.shutdown_telemetry()
    finally:
        engine.dispose()


def test_init_telemetry_configures_providers_and_shuts_down_cleanly(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "https://otlp-gateway-prod-us-east-0.grafana.net/otlp",
    )
    monkeypatch.setenv(
        "OTEL_EXPORTER_OTLP_HEADERS",
        "Authorization=Basic%20dGVzdDp0b2tlbg==",
    )
    monkeypatch.setenv("OTEL_SERVICE_NAME", "coffee-shop-test-service")
    monkeypatch.setenv("OTEL_PYTHON_LOG_LEVEL", "WARNING")

    mock_span_exporter = MagicMock()
    mock_metric_exporter = MagicMock()
    mock_log_exporter = MagicMock()

    monkeypatch.setattr(telemetry, "OTLPSpanExporter", lambda: mock_span_exporter)
    monkeypatch.setattr(telemetry, "OTLPMetricExporter", lambda: mock_metric_exporter)
    monkeypatch.setattr(telemetry, "OTLPLogExporter", lambda: mock_log_exporter)

    app = FastAPI()
    engine = create_engine("sqlite:///:memory:")
    root_logger = logging.getLogger()
    handlers_before = list(root_logger.handlers)

    try:
        assert telemetry.init_telemetry(app, engine, service_version="2.0.0") is True
        # Calling init_telemetry a second time is an idempotent no-op.
        assert telemetry.init_telemetry(app, engine, service_version="2.0.0") is False

        state = telemetry._state
        assert state is not None
        assert state.tracer_provider is not None
        assert state.meter_provider is not None
        assert state.logger_provider is not None
        assert state.log_handler is not None
        assert state.log_handler in root_logger.handlers
        assert state.log_handler.level == logging.WARNING
        assert (
            state.tracer_provider.resource.attributes["service.name"]
            == "coffee-shop-test-service"
        )
        assert state.tracer_provider.resource.attributes["service.version"] == "2.0.0"

        telemetry.shutdown_telemetry()

        assert telemetry._state is None
        assert state.log_handler not in root_logger.handlers
        assert list(root_logger.handlers) == handlers_before
        mock_span_exporter.shutdown.assert_called()
        mock_metric_exporter.shutdown.assert_called()
        mock_log_exporter.shutdown.assert_called()
    finally:
        engine.dispose()


def test_init_telemetry_uses_default_service_name_when_unset(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(
        "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
        "https://otlp-gateway-prod-us-east-0.grafana.net/otlp/v1/traces",
    )
    monkeypatch.setattr(telemetry, "OTLPSpanExporter", MagicMock)

    app = FastAPI()
    assert telemetry.init_telemetry(app) is True

    state = telemetry._state
    assert state is not None
    assert state.tracer_provider is not None
    assert (
        state.tracer_provider.resource.attributes["service.name"]
        == telemetry.DEFAULT_SERVICE_NAME
    )
    # Signal-specific traces endpoint only initializes the tracer provider.
    assert state.meter_provider is None
    assert state.logger_provider is None


def test_init_telemetry_fails_gracefully_on_exporter_error(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setenv(
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "https://otlp-gateway-prod-us-east-0.grafana.net/otlp",
    )

    def _boom() -> Any:
        raise RuntimeError("collector config error")

    monkeypatch.setattr(telemetry, "OTLPSpanExporter", _boom)

    app = FastAPI()
    with caplog.at_level(logging.WARNING, logger="app.telemetry"):
        assert telemetry.init_telemetry(app) is False

    assert telemetry._state is None
    assert "OpenTelemetry initialization failed" in caplog.text
