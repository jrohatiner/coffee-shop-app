"""OpenTelemetry instrumentation and OTLP export configuration.

Configures distributed tracing, metrics, and log export over OTLP/HTTP using
standard ``OTEL_*`` environment variables (for example, pointing directly at
Grafana Cloud's OTLP gateway).

When ``OTEL_EXPORTER_OTLP_ENDPOINT`` (and all signal-specific
``OTEL_EXPORTER_OTLP_*_ENDPOINT`` variables) are unset, or when
``OTEL_SDK_DISABLED=true``, initialization is a safe no-op so local
development, unit tests, and CI run cleanly without a live collector.
"""

from __future__ import annotations

import atexit
import logging
import os
import threading
from dataclasses import dataclass
from typing import TYPE_CHECKING

from opentelemetry import _logs, metrics, trace
from opentelemetry.exporter.otlp.proto.http._log_exporter import OTLPLogExporter
from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.instrumentation.logging import LoggingInstrumentor
from opentelemetry.instrumentation.logging.handler import LoggingHandler
from opentelemetry.instrumentation.sqlalchemy import SQLAlchemyInstrumentor
from opentelemetry.sdk._logs import LoggerProvider
from opentelemetry.sdk._logs.export import BatchLogRecordProcessor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

if TYPE_CHECKING:
    from fastapi import FastAPI
    from sqlalchemy.engine import Engine

logger = logging.getLogger(__name__)

DEFAULT_SERVICE_NAME = "coffee-shop-backend"
DEFAULT_SERVICE_VERSION = "1.0.0"

_OTLP_ENDPOINT_ENV_VARS: tuple[str, ...] = (
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
)

_TRUTHY_VALUES = frozenset({"1", "true", "yes", "on"})


@dataclass
class _TelemetryState:
    tracer_provider: TracerProvider | None = None
    meter_provider: MeterProvider | None = None
    logger_provider: LoggerProvider | None = None
    log_handler: logging.Handler | None = None
    instrumented_app: FastAPI | None = None
    instrumented_engine: Engine | None = None
    logging_instrumented: bool = False


_STATE_LOCK = threading.Lock()
_state: _TelemetryState | None = None
_atexit_registered = False


def _is_sdk_disabled() -> bool:
    raw = os.getenv("OTEL_SDK_DISABLED", "").strip().lower()
    return raw in _TRUTHY_VALUES


def is_telemetry_enabled() -> bool:
    """Return True when OTLP export is enabled and an endpoint is configured."""
    if _is_sdk_disabled():
        return False
    return any(bool(os.getenv(var, "").strip()) for var in _OTLP_ENDPOINT_ENV_VARS)


def _has_signal_endpoint(signal_env_var: str) -> bool:
    return bool(
        os.getenv(signal_env_var, "").strip()
        or os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT", "").strip()
    )


def _resolve_log_level() -> int:
    raw = os.getenv("OTEL_PYTHON_LOG_LEVEL", "INFO").strip().upper()
    level = logging.getLevelName(raw)
    return level if isinstance(level, int) else logging.INFO


def _build_resource(service_version: str = DEFAULT_SERVICE_VERSION) -> Resource:
    service_name = os.getenv("OTEL_SERVICE_NAME", "").strip() or DEFAULT_SERVICE_NAME
    environment = os.getenv("APP_ENV", "").strip() or (
        "production" if os.getenv("K_SERVICE", "").strip() else "development"
    )
    attributes: dict[str, str] = {
        "service.name": service_name,
        "service.version": service_version,
        "deployment.environment": environment,
    }
    return Resource.create(attributes)


def _register_atexit_once() -> None:
    global _atexit_registered
    if not _atexit_registered:
        atexit.register(shutdown_telemetry)
        _atexit_registered = True


def init_telemetry(
    app: FastAPI,
    engine: Engine | None = None,
    *,
    service_version: str = DEFAULT_SERVICE_VERSION,
) -> bool:
    """Initialize OpenTelemetry traces, metrics, and logs for the FastAPI app.

    Returns ``True`` if telemetry was initialized, or ``False`` if it was
    skipped (no endpoint configured, SDK disabled, or already initialized) or
    if initialization failed gracefully.
    """
    global _state

    with _STATE_LOCK:
        if _state is not None:
            return False
        if not is_telemetry_enabled():
            logger.debug(
                "OpenTelemetry disabled: OTEL_EXPORTER_OTLP_ENDPOINT is unset "
                "or OTEL_SDK_DISABLED is true."
            )
            return False

        new_state = _TelemetryState()
        try:
            resource = _build_resource(service_version=service_version)

            if _has_signal_endpoint("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"):
                tracer_provider = TracerProvider(resource=resource)
                tracer_provider.add_span_processor(
                    BatchSpanProcessor(OTLPSpanExporter())
                )
                trace.set_tracer_provider(tracer_provider)
                new_state.tracer_provider = tracer_provider

            if _has_signal_endpoint("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT"):
                metric_reader = PeriodicExportingMetricReader(OTLPMetricExporter())
                meter_provider = MeterProvider(
                    resource=resource,
                    metric_readers=[metric_reader],
                )
                metrics.set_meter_provider(meter_provider)
                new_state.meter_provider = meter_provider

            if _has_signal_endpoint("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"):
                logger_provider = LoggerProvider(resource=resource)
                logger_provider.add_log_record_processor(
                    BatchLogRecordProcessor(OTLPLogExporter())
                )
                _logs.set_logger_provider(logger_provider)
                log_handler = LoggingHandler(
                    level=_resolve_log_level(),
                    logger_provider=logger_provider,
                )
                logging.getLogger().addHandler(log_handler)
                new_state.logger_provider = logger_provider
                new_state.log_handler = log_handler

            LoggingInstrumentor().instrument(set_logging_format=False)
            new_state.logging_instrumented = True

            FastAPIInstrumentor.instrument_app(
                app,
                tracer_provider=new_state.tracer_provider,
                meter_provider=new_state.meter_provider,
            )
            new_state.instrumented_app = app

            if engine is not None:
                SQLAlchemyInstrumentor().instrument(
                    engine=engine,
                    tracer_provider=new_state.tracer_provider,
                )
                new_state.instrumented_engine = engine

            _state = new_state
            _register_atexit_once()
            logger.info(
                "OpenTelemetry initialized for service '%s'.",
                resource.attributes.get("service.name", DEFAULT_SERVICE_NAME),
            )
            return True
        except Exception:
            logger.warning(
                "OpenTelemetry initialization failed; continuing without telemetry.",
                exc_info=True,
            )
            _teardown_state(new_state)
            return False


def _teardown_state(state: _TelemetryState) -> None:
    if state.log_handler is not None:
        try:
            logging.getLogger().removeHandler(state.log_handler)
        except Exception:
            logger.debug("Failed to detach OpenTelemetry log handler.", exc_info=True)

    if state.instrumented_app is not None:
        try:
            FastAPIInstrumentor.uninstrument_app(state.instrumented_app)
        except Exception:
            logger.debug("Failed to uninstrument FastAPI app.", exc_info=True)

    if state.instrumented_engine is not None:
        try:
            SQLAlchemyInstrumentor().uninstrument(engine=state.instrumented_engine)
        except Exception:
            logger.debug("Failed to uninstrument SQLAlchemy engine.", exc_info=True)

    if state.logging_instrumented:
        try:
            LoggingInstrumentor().uninstrument()
        except Exception:
            logger.debug("Failed to uninstrument logging.", exc_info=True)

    for name, provider in (
        ("tracer", state.tracer_provider),
        ("meter", state.meter_provider),
        ("logger", state.logger_provider),
    ):
        if provider is None:
            continue
        try:
            provider.force_flush()
        except Exception:
            logger.debug(
                "Failed to flush OpenTelemetry %s provider.", name, exc_info=True
            )
        try:
            provider.shutdown()
        except Exception:
            logger.debug(
                "Failed to shut down OpenTelemetry %s provider.", name, exc_info=True
            )


def shutdown_telemetry() -> None:
    """Flush and shut down all configured OpenTelemetry providers."""
    global _state
    with _STATE_LOCK:
        state = _state
        _state = None
    if state is None:
        return
    _teardown_state(state)
