# Coffee Shop Ordering System ☕️

Full-stack app:

- Backend: FastAPI, SQLAlchemy, JWT, Socket.IO, Cloud Run ready
- Frontend: Next.js (TypeScript), Tailwind, shadcn-style UI, socket.io-client
- Seed data included

## Run locally

### Backend

```bash
cd backend
python3.11 -m venv .venv && source .venv/bin/activate
python -m pip install --upgrade pip
pip install --no-cache-dir --require-hashes -r requirements.txt
pip install pytest httpx websockets

# Quickstart with default SQLite fallback (creates dev.db when DATABASE_URL is unset)
export JWT_SECRET="local-dev-jwt-secret-key-12345"
python -c "import app.main"
python seed.py
uvicorn app.main:app --reload

# Optional: point DATABASE_URL at local PostgreSQL via .env (copied from .env.example)
# export DATABASE_URL="postgresql://postgres:postgres@localhost:5432/coffee"

# Run backend test suite (matches CI backend-checks)
PYTHONPATH=. python -m pytest -v
```

### Frontend

```bash
cd frontend
npm ci

# Verify static analysis, production compilation, and unit tests
npm run typecheck
npm run lint:all
npm run format:check
NEXT_PUBLIC_API_URL=/ npm run build
npm run test:unit

# Start local dev server on http://localhost:3000
npm run dev
```

## Observability (OpenTelemetry & Grafana Cloud)

The FastAPI backend (`backend/app/telemetry.py`) includes OpenTelemetry instrumentation for **traces** (FastAPI HTTP requests and SQLAlchemy queries), **metrics** (HTTP server metrics via FastAPI instrumentation), and **logs** (Python `logging` records correlated with trace/span IDs), exported over **OTLP/HTTP** (`http/protobuf`).

When `OTEL_EXPORTER_OTLP_ENDPOINT` (and signal-specific `OTEL_EXPORTER_OTLP_*_ENDPOINT` variables) are unset, telemetry initialization is a no-op so local development, unit tests, and CI run cleanly without a collector. Telemetry providers automatically flush and shut down on FastAPI lifespan exit and process exit.

> **Note:** The frontend (`frontend/`) is a statically exported Next.js SPA (`output: 'export'`). Never embed Grafana Cloud OTLP credentials in frontend bundles or `NEXT_PUBLIC_*` variables; configure OTLP export on the backend only.

### Environment Variables

| Variable                      | Required                | Default               | Description                                                                                                                                                   |
| ----------------------------- | ----------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Yes (to enable export)  | unset (no-op)         | Base OTLP/HTTP gateway URL (e.g., `https://otlp-gateway-<zone>.grafana.net/otlp`). The SDK appends `/v1/traces`, `/v1/metrics`, and `/v1/logs` automatically. |
| `OTEL_EXPORTER_OTLP_HEADERS`  | Yes (for Grafana Cloud) | unset                 | Comma-separated `key=value` headers sent with every OTLP request. For Grafana Cloud, use `Authorization=Basic%20<BASE64_CREDENTIALS>`.                        |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | No                      | `http/protobuf`       | OTLP transport protocol (`http/protobuf` is recommended for Grafana Cloud).                                                                                   |
| `OTEL_SERVICE_NAME`           | No                      | `coffee-shop-backend` | Logical service name reported in Grafana Tempo, Mimir, and Loki.                                                                                              |
| `OTEL_RESOURCE_ATTRIBUTES`    | No                      | unset                 | Additional comma-separated resource attributes (e.g., `deployment.environment=production,service.namespace=coffee-shop`).                                     |
| `OTEL_PYTHON_LOG_LEVEL`       | No                      | `INFO`                | Minimum Python logging level exported via OTLP logs.                                                                                                          |
| `OTEL_SDK_DISABLED`           | No                      | `false`               | Set to `true` to disable OpenTelemetry even when an endpoint is configured.                                                                                   |

Signal-specific endpoint overrides (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`) are also supported.

### Connecting to Grafana Cloud

1. In your Grafana Cloud Portal, open your stack and click **Details** on the **OpenTelemetry** tile to find:
   - Your **OTLP Endpoint** (for example, `https://otlp-gateway-prod-us-east-0.grafana.net/otlp`).
   - Your **Instance ID** (numeric stack ID).
2. Generate an Access Policy token (or click **Generate now** in the OpenTelemetry tile) with `metrics:write`, `traces:write`, and `logs:write` scopes.
3. Base64-encode `<INSTANCE_ID>:<API_TOKEN>` with no trailing newline:

   ```bash
   printf '%s:%s' "$GRAFANA_INSTANCE_ID" "$GRAFANA_API_TOKEN" | base64 | tr -d '\n'
   ```

4. Set the environment variables locally (in `backend/.env`, which is git-ignored) or in your deployment environment (never commit real credentials):

   ```bash
   export OTEL_SERVICE_NAME="coffee-shop-backend"
   export OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"
   export OTEL_EXPORTER_OTLP_ENDPOINT="https://otlp-gateway-<zone>.grafana.net/otlp"
   export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic%20<BASE64_INSTANCE_ID_COLON_API_TOKEN>"
   ```

   For Cloud Run deployments, store `OTEL_EXPORTER_OTLP_HEADERS` in Google Cloud Secret Manager and bind it at runtime rather than placing credentials in build configs or source control.

## Updating dependencies & lockfiles

### Backend (`backend/requirements.in` -> `backend/requirements.txt`)

Edit version bounds in `backend/requirements.in`, then recompile `backend/requirements.txt` against Python 3.11 (matching `python:3.11-slim` in `backend/Dockerfile`) with SHA-256 hashes:

```bash
docker run --rm -v "$PWD/backend:/work" -w /work python:3.11-slim sh -c \
  "pip install --no-cache-dir pip-tools && pip-compile --generate-hashes --strip-extras --output-file=requirements.txt requirements.in"
```

Or using a local Python 3.11 virtual environment with `pip-tools` installed:

```bash
cd backend
pip-compile --generate-hashes --strip-extras --output-file=requirements.txt requirements.in
```

### Frontend (`frontend/package.json` -> `frontend/package-lock.json`)

Edit `frontend/package.json`, refresh `frontend/package-lock.json`, and verify a clean immutable install:

```bash
cd frontend
npm install --package-lock-only
npm ci
NEXT_PUBLIC_API_URL=/ npm run build
```

See [AGENTS.md](./AGENTS.md) for full local CI, pre-commit, Firebase Hosting, and Cloud Build verification commands.
