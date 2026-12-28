# AGENTS.md — Coffee Shop Ordering System

This file defines repository conventions, deterministic dependency management, pre-commit guardrails, secret management and Cloud Run deployment guardrails, container release/SLSA provenance guardrails, architecture details, and exact local verification commands that mirror `.github/workflows/ci.yml`, `.github/workflows/deploy-backend.yml`, `.github/workflows/deploy-frontend.yml`, `backend/cloudbuild.yaml`, and `frontend/cloudbuild.yaml`.

## Repository Structure & Architecture

- `backend/` — FastAPI, SQLAlchemy 2.0.x, JWT (`python-jose` + `bcrypt`), and `python-socketio` ASGI backend running on Python 3.11 (`app/main.py`, `seed.py`, `tests/`, `pyproject.toml`, `requirements.in`, `requirements.txt`, `requirements-dev.in`, `requirements-dev.txt`, `Dockerfile`, `.dockerignore`, `cloudbuild.yaml`, `.env.example`) deployed to Cloud Run as `coffee-backend` in `us-central1`.
  - REST routers in `backend/app/main.py`: `/api/auth`, `/api/dashboard`, `/api/orders`, `/api/inventory`, `/api/reports`, `/api/users` (with legacy root prefixes `/auth`, `/dashboard`, `/orders`, `/inventory`, `/reports`, `/users` retained for compatibility).
  - Socket.IO ASGI endpoint in `backend/app/websockets.py`: mounted at `/ws` with `socketio_path='/ws/socket.io'`.
- `frontend/` — Next.js `14.1.0` (Pages Router, TypeScript, Tailwind CSS, `socket.io-client`) frontend (`package.json`, `package-lock.json`, `tsconfig.json`, `next.config.js`, `.eslintrc.json`, `.prettierrc.json`, `.stylelintrc.json`, `firebase.json`, `cloudbuild.yaml`) configured for static HTML export (`output: 'export'`, `images: { unoptimized: true }`) into `frontend/out` and deployed to Firebase Hosting (`cleanUrls: true`).
- `.github/workflows/ci.yml` — Unconditional GitHub Actions jobs (`backend-static-and-tests`, `frontend-css-lint`, `frontend-checks-and-unit-tests`, and `frontend-e2e`, where `frontend-checks-and-unit-tests` exports `outputs.artifact_name` for its attempt-scoped `frontend/out` artifact and `frontend-e2e` depends on it and downloads `${{ needs.frontend-checks-and-unit-tests.outputs.artifact_name }}` to preserve retry safety on both failed-job retries and full re-runs, all feeding into `ci-gate`) triggered on every push, pull request, and merge group targeting `main` (with no `paths:` filters).
- `.github/workflows/deploy-backend.yml` — Backend container hygiene & Cloud Build schema verification (`verify`, read-only on all PRs and `main` backend pushes) and isolated Workload Identity Federation deployment (`deploy`, SLSA v1.0 provenance attestation and Cloud Run rollout by immutable `@sha256:` digest on `main`).
- `.github/workflows/deploy-frontend.yml` — Frontend static export verification (`verify`, enforcing TypeScript, ESLint, Prettier, unit tests, Firebase config, static export bundle audit, and release archive packaging) and CSS lint (`verify-css`), running read-only on all PRs and `main` frontend pushes, plus isolated Workload Identity Federation deployment with SHA-256 manifest provenance attestation (`deploy`) restricted to `main` pushes and `workflow_dispatch`.
- `.pre-commit-config.yaml` — Pre-commit hooks enforcing Ruff, Mypy, locked local Prettier (`frontend/` and Markdown), ESLint, TypeScript typecheck, Stylelint (`frontend/**/*.css`), YAML syntax, and whitespace rules.

## Environment Variables & Local Setup

### Backend

- `JWT_SECRET`: **Required** whenever `app.auth` or `app.main` is imported. Locally, it must be at least 8 characters and must not match insecure placeholders (`dev_secret_key`, `secret`, `password`, `changeme`, `replace-me`, `replace-with-strong-random`). In production (`APP_ENV=production` or `K_SERVICE` set), it must be at least 32 characters and bound from Secret Manager.
- `DATABASE_URL`: Optional for local runs and smoke checks. When unset or blank locally, `backend/app/database.py` defaults to `sqlite:///./dev.db` with `check_same_thread=False` and `PRAGMA foreign_keys=ON`. Set `DATABASE_URL=postgresql://postgres:postgres@localhost:5432/coffee_test` to target PostgreSQL locally; in production it is required and bound from Secret Manager.

Copy the tracked template `backend/.env.example` to `backend/.env` (which remains ignored by Git) for local development:

```bash
cp backend/.env.example backend/.env
```

### Frontend

- `NEXT_PUBLIC_API_URL`: Base URL for Axios REST calls (`frontend/lib/api.ts`). Required for release builds; never falls back to `http://localhost:8000` in production (`NODE_ENV=production`).
- `NEXT_PUBLIC_SOCKET_URL`: Optional direct origin for Socket.IO (`frontend/hooks/useSocket.ts`) to connect directly to Cloud Run (`coffee-backend`) when CDN rewrites strip WebSocket `Upgrade` headers. Falls back to `NEXT_PUBLIC_API_URL` (or same-origin `/ws/socket.io` when relative/unset in production).
- `FIREBASE_PROJECT_ID`: Explicit target Firebase project passed via `--project "$FIREBASE_PROJECT_ID"` (`frontend/.firebaserc` intentionally omits hardcoded project aliases).

## Deterministic Dependency Installation & Lockfile Maintenance

### Backend (`backend/requirements.in` -> `backend/requirements.txt`, `backend/requirements-dev.in` -> `backend/requirements-dev.txt`)

`backend/requirements.txt` (runtime) and `backend/requirements-dev.txt` (linting, typechecking, schema validation, and testing: `ruff`, `mypy`, `pytest`, `httpx`, `websockets`, `pyyaml`, `check-jsonschema`, constrained via `-c requirements.txt`) are hash-locked files compiled for Python 3.11 (`python:3.11-slim` in `backend/Dockerfile`). Never hand-edit `backend/requirements.txt` or `backend/requirements-dev.txt`, and never mix unhashed packages into a `--require-hashes` install command.

To update backend runtime or development dependencies, edit `backend/requirements.in` and/or `backend/requirements-dev.in` and recompile against Python 3.11 so wheel and sdist SHA-256 hashes match `python:3.11-slim` (always compile `requirements.txt` before `requirements-dev.txt` so `-c requirements.txt` constraints stay synchronized):

```bash
docker run --rm -v "$PWD/backend:/work" -w /work python:3.11-slim sh -c \
  "pip install --no-cache-dir pip-tools && \
   pip-compile --generate-hashes --strip-extras --output-file=requirements.txt requirements.in && \
   pip-compile --generate-hashes --strip-extras --output-file=requirements-dev.txt requirements-dev.in"
```

Alternatively, from an activated Python 3.11 virtual environment with `pip-tools` installed:

```bash
cd backend
pip-compile --generate-hashes --strip-extras --output-file=requirements.txt requirements.in
pip-compile --generate-hashes --strip-extras --output-file=requirements-dev.txt requirements-dev.in
```

Key compatibility constraints maintained in `backend/requirements.in`:

- `sqlalchemy>=2.0.0,<2.1.0` so `postgresql://` URLs route to `psycopg2-binary`.
- `bcrypt>=4.0.1,<5.0.0` for compatible `$2b$12$` password hashing in `app/auth.py` and `seed.py`.
- `pydantic>=2.7.0,<3.0.0` and `fastapi>=0.115.0,<1.0.0` for Pydantic v2 (`TypeAdapter`, `model_validate`, and `orm_mode`/`from_attributes`) and Starlette CORS compatibility.
- `python-socketio>=5.11.0,<6.0.0` (do not use the non-existent `python-socketio[asgi]` extra).

### Frontend (`frontend/package.json` -> `frontend/package-lock.json`)

`frontend/package-lock.json` is tracked in git (do not ignore lockfiles in `.gitignore`). Always install the locked dependency tree with `npm ci`. After updating `frontend/package.json`, regenerate `frontend/package-lock.json` and verify a clean build:

```bash
cd frontend
npm install --package-lock-only
npm ci
NEXT_PUBLIC_API_URL=/ npm run build
```

## Secret Management, Release & Provenance Guardrails

- **No Plaintext Secrets in Build Configs**: `backend/cloudbuild.yaml` must never define plaintext password or signing-key substitutions (such as `_DB_PASS` or `_JWT_SECRET`) or `'replace-me'` defaults.
- **Cloud Run Secret Manager Bindings**: `DATABASE_URL` and `JWT_SECRET` are bound at runtime on Cloud Run via `--set-secrets=DATABASE_URL=${_DB_URL_SECRET}:latest,JWT_SECRET=${_JWT_SECRET_NAME}:latest`. Do not inject secret payloads into Cloud Build `availableSecrets` or `secretEnv`.
- **Dedicated Least-Privilege Identities**: Cloud Build executes under `projects/$PROJECT_ID/serviceAccounts/${_BUILD_SERVICE_ACCOUNT}` with `options.logging: CLOUD_LOGGING_ONLY`, and Cloud Run executes under `--service-account=${_RUN_SERVICE_ACCOUNT}`.
- **Custom Delimiter for Non-Secret Env Vars & Concurrency/DB Pool Parity**: `gcloud run deploy` in both `backend/cloudbuild.yaml` and `.github/workflows/deploy-backend.yml` sets `--concurrency` (default `40`) and passes non-secret environment variables using `--set-env-vars=^|^INSTANCE_UNIX_SOCKET=...|APP_ENV=production|DB_POOL_SIZE=...|DB_MAX_OVERFLOW=...|DB_POOL_TIMEOUT=...|DB_POOL_RECYCLE=...|DB_POOL_PRE_PING=...` (defaults `20`, `20`, `15`, `1800`, and `true`) so colons in Cloud SQL connection names never collide with `gcloud` argument delimiters and Cloud Run concurrency stays aligned with the 40-connection SQLAlchemy pool.
- **Production Startup Guards**: When `APP_ENV=production` or `K_SERVICE` is set, `app.auth` and `app.database` reject placeholder values (`replace-me`, `dev_secret_key`, `YOUR_PROJECT_ID`, `YOUR_DB_PASSWORD`, `local-dev-secret-not-for-production`), unconfigured `DATABASE_URL` / `INSTANCE_UNIX_SOCKET` values, and any `JWT_SECRET` shorter than 32 characters with `RuntimeError`.
- **No Mutable `:latest` Image Tags & `@sha256:` Digest Deployment**: Every build in `backend/cloudbuild.yaml` tags the image with `$BUILD_ID` (and `$COMMIT_SHA` whenever Git metadata is present), resolves the pushed `@sha256:` digest from Artifact Registry (`RepoDigests`) into `/workspace/image-digest.txt`, and deploys that immutable `@sha256:` digest to Cloud Run (keeping `$BUILD_ID` unconditional so manual `gcloud builds submit` works when `$COMMIT_SHA` is empty). On GitHub Actions, `.github/workflows/deploy-backend.yml` builds `coffee-backend:verify-${{ github.sha }}` once in `verify` (under read-only `contents: read` permissions), audits `/app`, runs smoke checks and `pytest`, uploads `backend-container-manifest-${{ github.sha }}-${{ github.run_attempt }}` on all triggers, and on `main` `push`/`workflow_dispatch` exports and uploads the compressed container archive `backend-container-image-${{ github.sha }}-${{ github.run_attempt }}` (with short retention) while exporting `manifest_artifact_name`, `image_artifact_name`, and `image_archive_sha256` via `jobs.verify.outputs`. The `deploy` job (without `actions/checkout`, `docker/setup-buildx-action`, or `docker/build-push-action`) downloads the verified manifest and container archive via `needs.verify.outputs`, verifies the archive SHA-256 and `/app` checksum manifest inside the loaded image (`docker load`), tags and pushes `${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/coffee-repo/coffee-backend:${GITHUB_SHA}`, resolves its pushed `@sha256:` digest from `docker image inspect` (`RepoDigests`), uploads `backend-release-digest-${{ github.sha }}-${{ github.run_attempt }}` so job retries and workflow re-runs do not collide with immutable `actions/upload-artifact` v4 names, publishes a SLSA v1.0 provenance attestation bound to the pushed `@sha256:` digest before deployment, and deploys `coffee-backend-migrate` and `coffee-backend` by immutable `@sha256:` digest via Workload Identity Federation. Disable overlapping push triggers in Cloud Build on `main` when `.github/workflows/deploy-backend.yml` is enabled so concurrent pipelines do not race.
- **SLSA Build Provenance, Hardened Substitutions & Filtered Build Context**: `backend/cloudbuild.yaml` sets `timeout: '1200s'`, enforces `dir: 'backend'` on all five steps (falling back to `/workspace` when `/workspace/Dockerfile` exists for directory-scoped manual submissions), pins all five builder images (`cloud-sdk` and `docker`) by `@sha256:` digest, validates `_REGION`, `_CLOUD_SQL_INSTANCE`, `_BUILD_SERVICE_ACCOUNT`, `_RUN_SERVICE_ACCOUNT`, `_DB_URL_SECRET`, and `_JWT_SECRET_NAME` in `validate-substitutions`, passes `${_REGION}` as positional arguments in steps 2–5, and registers `${_REGION}-docker.pkg.dev/$PROJECT_ID/coffee-repo/coffee-backend:$BUILD_ID` in top-level `images` with `options.requestedVerifyOption: VERIFIED` (note that full SLSA Level 3 source provenance in Cloud Build requires trigger-driven builds from connected repositories). `backend/Dockerfile` pins `python:3.11-slim` by `@sha256:` digest, and `backend/.dockerignore` excludes `cloudbuild.yaml`, `Dockerfile`, `pyproject.toml`, `requirements.in`, `seed.py`, `app/routers/_init_.py`, `tests/`, `.env*`, `.venv/`, `__pycache__/`, `.mypy_cache/`, `.ruff_cache/`, and `*.db` so `/app` in the production container image contains only `app/` and `requirements.txt`.
- **Frontend Cloud Build Hardening & Provenance (`frontend/cloudbuild.yaml`)**: Every step pins `node:22@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb`, executes under `projects/$PROJECT_ID/serviceAccounts/${_BUILD_SERVICE_ACCOUNT}` with `options.logging: CLOUD_LOGGING_ONLY` and `options.requestedVerifyOption: VERIFIED`, runs `validate-substitutions` first (rejecting empty or placeholder `_BUILD_SERVICE_ACCOUNT`, `_ARTIFACT_BUCKET`, and `_NEXT_PUBLIC_API_URL`, as well as `http://localhost:8000` URLs), enforces the 8-page HTML check and `out/manifest.sha256` verification, archives `frontend/out/manifest.sha256` to `gs://${_ARTIFACT_BUCKET}/frontend/$BUILD_ID/` via `artifacts.objects`, and deploys with locked `./node_modules/.bin/firebase` (`firebase-tools` `15.37.0` in `frontend/package.json` and `frontend/package-lock.json`) with zero `npx --yes firebase-tools` calls.
- **Frontend GitHub Actions Artifact Promotion (`.github/workflows/deploy-frontend.yml`)**: Top-level permissions stay `contents: read` (granting `id-token: write` and `attestations: write` only to `deploy`), every `uses:` step pins a verified 40-character commit SHA with `persist-credentials: false` on every `actions/checkout` step, `verify` builds `frontend/out` once, uploads `frontend-hosting-bundle-${{ github.sha }}.tar.gz` (containing `frontend/out`, `frontend/out/manifest.sha256`, `frontend/firebase.json`, and `frontend/.firebaserc`) under the attempt-scoped artifact name `frontend-hosting-bundle-${{ github.sha }}-${{ github.run_attempt }}`, and exports that artifact name via `jobs.verify.outputs.artifact_name` on every event, and `deploy` installs locked CLI tooling via `npm ci --ignore-scripts` prior to WIF cloud auth, downloads `${{ needs.verify.outputs.artifact_name }}` and verifies `manifest.sha256` from the promoted archive without running `npm run build` again (preserving retry safety on both failed-job retries and full re-runs), attests provenance, and deploys via `./node_modules/.bin/firebase`.

## Pre-commit and Static Analysis Guardrails

Install frontend dependencies and Git pre-commit hooks locally so every commit enforces Python and frontend formatting, linting, type checking, YAML syntax, and whitespace rules:

```bash
npm --prefix frontend ci --no-audit --no-fund
pre-commit install
pre-commit run --all-files
```

Note: `.pre-commit-config.yaml` pins `mirrors-mypy` `additional_dependencies` (`bcrypt`, `fastapi`, `pydantic`, `sqlalchemy`) to match the locked versions in `backend/requirements.txt`; keep them in sync whenever `backend/requirements.txt` is recompiled.

### Python Lint, Format, and Type Checking (`backend/`, `scripts/`)

```bash
ruff check --config backend/pyproject.toml backend scripts
ruff format --check --config backend/pyproject.toml backend scripts
mypy --config-file backend/pyproject.toml backend scripts
```

### Frontend TypeScript, ESLint, and Prettier (`frontend/`)

```bash
npm --prefix frontend ci --no-audit --no-fund
(cd frontend && ./node_modules/.bin/tsc --noEmit --incremental false)
npm --prefix frontend run lint:all
npm --prefix frontend run format:check
npm --prefix frontend run format
```

### Markdown Formatting (Prettier)

```bash
./frontend/node_modules/.bin/prettier --check "**/*.md"
./frontend/node_modules/.bin/prettier --write "**/*.md"
```

## Local Verification Commands (CI & Cloud Build Parity)

Run all commands below from the repository root (`coffee-shop-app/`) before opening or updating a pull request.

### Post-Merge Conflict Resolution & CI Parity Gate

Whenever a branch merges `main` (`git merge main`) and resolves any conflict—even if only one side appears affected—you **must** re-run full backend and frontend verification locally before pushing:

1. **Backend**:
   - `python -m compileall -q backend scripts`
   - `ruff check --config backend/pyproject.toml backend scripts`
   - `ruff format --check --config backend/pyproject.toml backend scripts`
   - `mypy --config-file backend/pyproject.toml backend scripts`
   - `cd backend && JWT_SECRET="local-dev-jwt-secret-key-12345" python -c "import app.main" && PYTHONPATH=. python -m pytest -v`
2. **Frontend**:
   - `cd frontend && npm run typecheck && npm run lint:all && npm run format:check && npm run test:unit`
   - `cd frontend && NEXT_PUBLIC_API_URL=/ NEXT_TELEMETRY_DISABLED=1 npm run build`
   - `cd frontend && npm run test:e2e`
3. **GitHub Repository Ruleset & Branch Protection (`main`)**:
   - `.github/workflows/ci.yml` defines a `merge_group:` trigger alongside `push` and `pull_request` on `main` (with no `paths:` filters).
   - Three active CI check jobs (`Backend Static Analysis & Tests` / `backend-static-and-tests`, `Frontend Checks & Unit Tests` / `frontend-checks-and-unit-tests`, and `Frontend Playwright E2E` / `frontend-e2e`) feed into the terminal `CI Gate` (`ci-gate`) aggregator job, which runs with `if: always()` and passes only when all three upstream jobs succeed (`scripts/verify_release_configs.py` enforces these trigger and aggregator invariants on every pull request).
   - Because `jrohatiner/coffee-shop-app` is a personal (`User`-owned) public repository where GitHub Merge Queue is unavailable (Merge Queue requires an organization repository), `main` protection is enforced as code via GitHub Repository Rulesets in `.github/rulesets/main-protection.json` (requiring pull requests, deletion and non-fast-forward protection, and the `CI Gate` status check with `strict_required_status_checks_policy: true`). The `merge_group:` trigger in `.github/workflows/ci.yml` is retained for future organization migration.
   - Audit or apply the live ruleset manually with repository administration credentials outside standard CI workflows (keeping CI tokens read-only):
     - `python scripts/sync_main_ruleset.py --check`
     - `python scripts/sync_main_ruleset.py --apply`

### 1. Backend Setup, Static Analysis & `.gitignore` Verification

```bash
! git check-ignore -q backend/.env.example
git ls-files --error-unmatch backend/.env.example
git check-ignore -q backend/.env

cd backend
python3.11 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
pip install --no-cache-dir --require-hashes -r requirements.txt -r requirements-dev.txt

cd ..
ruff check --config backend/pyproject.toml backend scripts
ruff format --check --config backend/pyproject.toml backend scripts
mypy --config-file backend/pyproject.toml backend scripts
```

### 2. Backend Smoke Checks (SQLite Default & PostgreSQL)

```bash
cd backend
unset DATABASE_URL
rm -f dev.db
JWT_SECRET="local-dev-jwt-secret-key-12345" python -c "import app.main"
JWT_SECRET="local-dev-jwt-secret-key-12345" python seed.py
rm -f dev.db
```

When a local or containerized PostgreSQL instance is running on `localhost:5432`:

```bash
cd backend
DATABASE_URL="postgresql://postgres:postgres@localhost:5432/coffee_test" \
  JWT_SECRET="local-dev-jwt-secret-key-12345" \
  python -c "import app.main"
DATABASE_URL="postgresql://postgres:postgres@localhost:5432/coffee_test" \
  JWT_SECRET="local-dev-jwt-secret-key-12345" \
  python seed.py
```

### 3. Validate `backend/cloudbuild.yaml`, Provenance & Production Startup Guards

```bash
python3 -c '
import re, yaml
from pathlib import Path

text = Path("backend/cloudbuild.yaml").read_text()
assert "replace-me" not in text
assert not re.search(r"coffee-repo/coffee-backend(?![:@])|coffee-repo/coffee-backend:latest\b", text)
cfg = yaml.safe_load(text)
subs = cfg.get("substitutions", {})
assert "_DB_PASS" not in subs and "_JWT_SECRET" not in subs
assert cfg.get("timeout") == "1200s"
assert cfg.get("serviceAccount") == "projects/$PROJECT_ID/serviceAccounts/${_BUILD_SERVICE_ACCOUNT}"
assert cfg.get("options", {}).get("logging") == "CLOUD_LOGGING_ONLY"
assert cfg.get("options", {}).get("requestedVerifyOption") == "VERIFIED"
assert "${_REGION}-docker.pkg.dev/$PROJECT_ID/coffee-repo/coffee-backend:$BUILD_ID" in cfg.get("images", [])
assert [s["id"] for s in cfg["steps"]] == ["validate-substitutions", "build-image", "test-image", "push-image", "deploy-cloud-run"]
for step in cfg["steps"]:
    assert "availableSecrets" not in cfg and "secretEnv" not in step
    assert step.get("dir") == "backend"
    assert re.search(r"@sha256:[0-9a-f]{64}$", step["name"])
deploy_args = " ".join(cfg["steps"][-1]["args"])
assert "--concurrency=${_RUN_CONCURRENCY}" in deploy_args
assert "--service-account=${_RUN_SERVICE_ACCOUNT}" in deploy_args
assert "--set-env-vars=^|^INSTANCE_UNIX_SOCKET=${_CLOUD_SQL_INSTANCE}|APP_ENV=production|DB_POOL_SIZE=${_DB_POOL_SIZE}|DB_MAX_OVERFLOW=${_DB_MAX_OVERFLOW}|DB_POOL_TIMEOUT=${_DB_POOL_TIMEOUT}|DB_POOL_RECYCLE=${_DB_POOL_RECYCLE}|DB_POOL_PRE_PING=${_DB_POOL_PRE_PING}" in deploy_args
assert "--set-secrets=DATABASE_URL=${_DB_URL_SECRET}:latest,JWT_SECRET=${_JWT_SECRET_NAME}:latest" in deploy_args

wf = yaml.safe_load(Path(".github/workflows/deploy-backend.yml").read_text())
verify_outputs = wf["jobs"]["verify"].get("outputs", {})
assert {"manifest_artifact_name", "image_artifact_name", "image_archive_sha256"} <= set(verify_outputs)
deploy_steps = wf["jobs"]["deploy"]["steps"]
deploy_uses = [str(s.get("uses", "")) for s in deploy_steps if "uses" in s]
assert not any(u.startswith(("docker/build-push-action@", "docker/setup-buildx-action@", "actions/checkout@")) for u in deploy_uses)
deploy_runs = "\n".join(str(s.get("run", "")) for s in deploy_steps)
assert not re.search(r"\bdocker\s+(?:buildx\s+)?build\b", deploy_runs)
assert {s.get("with", {}).get("name") for s in deploy_steps if str(s.get("uses", "")).startswith("actions/download-artifact@")} == {
    "${{ needs.verify.outputs.manifest_artifact_name }}",
    "${{ needs.verify.outputs.image_artifact_name }}",
}
assert "backend-container-manifest.sha256" in deploy_runs and "docker load" in deploy_runs and "docker push" in deploy_runs and "RepoDigests" in deploy_runs
wf_deploy_run = next(s["run"] for s in deploy_steps if s.get("name") == "Deploy attested digest to Cloud Run")
assert "--concurrency=\"$RUN_CONCURRENCY\"" in wf_deploy_run
assert "--set-env-vars=\"^|^INSTANCE_UNIX_SOCKET=${CLOUD_SQL_INSTANCE}|APP_ENV=production|DB_POOL_SIZE=${DB_POOL_SIZE}|DB_MAX_OVERFLOW=${DB_MAX_OVERFLOW}|DB_POOL_TIMEOUT=${DB_POOL_TIMEOUT}|DB_POOL_RECYCLE=${DB_POOL_RECYCLE}|DB_POOL_PRE_PING=${DB_POOL_PRE_PING}\"" in wf_deploy_run
print("cloudbuild.yaml and deploy-backend.yml structure and provenance verified.")
'

cd backend
python3 -c '
import os, subprocess, sys

for mod in ("app.auth", "app.database"):
    env = {**os.environ, "K_SERVICE": "coffee-backend", "JWT_SECRET": "replace-me"}
    res = subprocess.run([sys.executable, "-c", f"import {mod}"], env=env, capture_output=True, text=True)
    assert res.returncode != 0 and ("RuntimeError" in res.stderr or "ConfigurationError" in res.stderr), res.stderr
print("Production startup guards verified.")
'
```

### 4. Backend `pytest` Suite (SQLite Default & PostgreSQL)

Default local containerless run (isolated SQLite fallback with `PRAGMA foreign_keys=ON`):

```bash
cd backend
unset DATABASE_URL
JWT_SECRET="local-dev-jwt-secret-key-12345" PYTHONPATH=. python -m pytest -v
```

PostgreSQL 15 parity run matching CI (`Backend Checks` -> `Run pytest suite`):

```bash
cd backend
DATABASE_URL="postgresql://postgres:postgres@localhost:5432/coffee_test" \
  JWT_SECRET="local-dev-jwt-secret-key-12345" \
  PYTHONPATH=. python -m pytest -v
```

### 5. Backend Container & Cloud Build Pipeline Gate

1. **Validate `backend/cloudbuild.yaml` syntax and provenance invariants**:

   ```bash
   yq -e '.timeout == "1200s" and .options.requestedVerifyOption == "VERIFIED" and (.images | length > 0) and (.steps | length == 5) and ([.steps[].dir] | all(. == "backend"))' backend/cloudbuild.yaml
   ```

   Or with Python (`PyYAML`):

   ```bash
   python3 -c '
   import pathlib, re, yaml
   raw = pathlib.Path("backend/cloudbuild.yaml").read_text()
   cfg = yaml.safe_load(raw)
   assert cfg["timeout"] == "1200s"
   assert cfg["options"]["requestedVerifyOption"] == "VERIFIED"
   assert "${_REGION}-docker.pkg.dev/$PROJECT_ID/coffee-repo/coffee-backend:$BUILD_ID" in cfg["images"]
   assert [s["id"] for s in cfg["steps"]] == ["validate-substitutions", "build-image", "test-image", "push-image", "deploy-cloud-run"]
   for step in cfg["steps"]:
       assert step.get("dir") == "backend"
       assert re.search(r"@sha256:[0-9a-f]{64}$", step["name"])
   assert not re.search(r"coffee-repo/coffee-backend(?![:@])|coffee-repo/coffee-backend:latest\b", raw)
   print("cloudbuild.yaml validation passed")
   '
   ```

2. **Build `backend/Dockerfile` and inspect built image contents** (verify `.dockerignore` excludes `cloudbuild.yaml`, `Dockerfile`, `pyproject.toml`, `requirements.in`, `seed.py`, `app/routers/_init_.py`, `tests/`, `.env*`, `.venv/`, `__pycache__/`, `.mypy_cache/`, `.ruff_cache/`, and `*.db` so `/app` contains only `app/` and `requirements.txt`):

   ```bash
   docker build -t coffee-backend:local backend
   test "$(docker run --rm --entrypoint find coffee-backend:local /app -mindepth 1 -maxdepth 1 | LC_ALL=C sort)" = "$(printf '/app/app\n/app/requirements.txt')"
   docker run --rm --entrypoint find coffee-backend:local /app -mindepth 1 -maxdepth 3 | LC_ALL=C sort
   ```

3. **Run ephemeral container smoke, static analysis, and `pytest` gate** (reproduces `test-image` in `backend/cloudbuild.yaml` without baking dev dependencies, tests, or seed scripts into `coffee-backend:local`):

   ```bash
   cd backend
   tar -cf - pyproject.toml requirements-dev.txt seed.py cloudbuild.yaml .env.example tests | docker run --rm -i \
     -e JWT_SECRET="cloudbuild-test-jwt-secret-key" \
     coffee-backend:local \
     sh -ceu '
       tar -xf - -C /app
       unset DATABASE_URL
       python -c "import app.main"
       python seed.py
       rm -f dev.db
       pip install --no-cache-dir --require-hashes -r requirements.txt -r requirements-dev.txt
       ruff check --config pyproject.toml .
       ruff format --check --config pyproject.toml .
       mypy --config-file pyproject.toml .
       PYTHONPATH=. python -m pytest -v
     '
   ```

### 6. Frontend Setup, Typecheck, Lint, Format, Unit Tests, and E2E (`frontend/`)

```bash
cd frontend
npm ci --no-audit --no-fund

# Full local lint checks (ESLint, Stylelint, and TSX token guard)
npm run lint:all

# Static analysis & unit tests: runs typecheck, lint:all, format:check, and test:unit
# (matches CI frontend-checks-and-unit-tests, deploy-frontend.yml, and frontend/cloudbuild.yaml)
npm run check

# Production Next.js static export build
NEXT_PUBLIC_API_URL=/ NEXT_TELEMETRY_DISABLED=1 npm run build

# Playwright Chromium E2E suite (matches CI frontend-e2e)
npx playwright install --with-deps chromium
npm run test:e2e
```

### 7. Static Next.js Build, Export, and Bundle Audit

Build the static export into `frontend/out` with production API/Socket URLs and verify that all eight static HTML pages exist with zero `http://localhost:8000` references and zero legacy vendor-prefixed CSS rules:

```bash
cd frontend
npm run lint:css
npm run format:check

NEXT_PUBLIC_API_URL="https://coffee-backend-example.us-central1.run.app" \
NEXT_PUBLIC_SOCKET_URL="https://coffee-backend-example.us-central1.run.app" \
npm run build

NEXT_PUBLIC_API_URL="https://coffee-backend-example.us-central1.run.app" npm run export

for page in index.html login.html dashboard.html orders.html inventory.html reports.html users.html 404.html; do
  test -f "out/$page"
done
test "$(find out -maxdepth 1 -name '*.html' | wc -l | tr -d ' ')" -eq 8
! grep -rnF 'http://localhost:8000' out/
! grep -rnE -- '-moz-tab-size|-o-tab-size|-moz-column-gap|::-moz-placeholder' out/_next/static/css/

cd out
find . -type f ! -name 'manifest.sha256' -print0 \
  | LC_ALL=C sort -z \
  | xargs -0 sha256sum > manifest.sha256
sha256sum -c manifest.sha256
```

### 8. Firebase Hosting & CI Workflow Validation

```bash
cd frontend
node -e '
  const fs = require("node:fs");
  const assert = require("node:assert/strict");

  const firebaseConfig = JSON.parse(fs.readFileSync("firebase.json", "utf8"));
  assert.equal(firebaseConfig.hosting?.public, "out");
  assert.equal(firebaseConfig.hosting?.cleanUrls, true);

  const rewrites = firebaseConfig.hosting?.rewrites ?? [];
  const expectedSources = ["/api/**", "/ws/**"];
  assert.deepEqual(
    rewrites.map((entry) => entry.source),
    expectedSources,
    "hosting.rewrites must only include /api/** and /ws/**"
  );
  for (const source of expectedSources) {
    const rule = rewrites.find((entry) => entry.source === source);
    assert.ok(rule, `Missing rewrite for ${source}`);
    assert.equal(rule.run?.serviceId, "coffee-backend");
    assert.equal(rule.run?.region, "us-central1");
  }

  const firebasercRaw = fs.readFileSync(".firebaserc", "utf8");
  assert.ok(!firebasercRaw.includes("YOUR_FIREBASE_PROJECT_ID"));
  JSON.parse(firebasercRaw);
  console.log("Firebase Hosting configuration valid.");
'

cd ..
(
  cd frontend
  npm ci --ignore-scripts --no-audit --no-fund
  test "$(./node_modules/.bin/firebase --version)" = "15.37.0"
)

# Verify Cloud Build and GitHub Actions release configs (including the four-step
# frontend/cloudbuild.yaml pipeline: validate-substitutions -> install-frontend-deps ->
# build-static-export -> deploy-firebase-hosting) with the shared verifier:
python scripts/verify_release_configs.py

# Run check-jsonschema from the hash-locked backend dev environment (backend/requirements-dev.txt)
check-jsonschema --builtin-schema vendor.github-workflows .github/workflows/ci.yml .github/workflows/deploy-frontend.yml .github/workflows/deploy-backend.yml
check-jsonschema --builtin-schema vendor.cloudbuild backend/cloudbuild.yaml frontend/cloudbuild.yaml
```

## Guardrails

- Do not ignore `frontend/package-lock.json` in `.gitignore` or hand-edit `backend/requirements.txt` without SHA-256 hashes.
- Keep `"strict": true`, `"skipLibCheck": false`, `"noUnusedLocals": true`, and `"noUnusedParameters": true` enabled in `frontend/tsconfig.json`.
- Avoid explicit `any` annotations; share API payload interfaces via `frontend/types/api.ts` (matching `backend/app/schemas.py`) and narrow `unknown` errors with `axios.isAxiosError`.
- Do not add workflow path filters to `.github/workflows/ci.yml` or `pull_request` triggers in `.github/workflows/deploy-backend.yml` and `.github/workflows/deploy-frontend.yml` that could skip required branch-protection checks.
- Keep CI token permissions read-only (`contents: read`) unless a job explicitly publishes artifacts or attestations, pin actions across `.github/workflows/ci.yml`, `.github/workflows/deploy-backend.yml`, and `.github/workflows/deploy-frontend.yml` to 40-character commit SHAs with `persist-credentials: false` on every `actions/checkout` step, install backend container test dependencies with `--require-hashes -r requirements.txt -r requirements-dev.txt`, enforce `timeout: '1200s'` and `npm run check` in `frontend/cloudbuild.yaml`, and disable overlapping Cloud Build `main` push triggers when `.github/workflows/deploy-backend.yml` is active.
- Never allow `http://localhost:8000` fallbacks in production frontend builds (`frontend/out`).
- Remove untracked local artifacts (`backend/dev.db`, `frontend/tsconfig.tsbuildinfo`) before committing.
