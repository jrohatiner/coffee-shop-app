import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from .auth import (
    get_jwt_secret,
    shutdown_password_executor,
    start_password_executor,
)
from .database import engine
from .db_bootstrap import (
    _ensure_postgres_trgm_index_autocommit as _ensure_postgres_trgm_index,
)
from .db_bootstrap import (
    bootstrap_database,
    ensure_indexes,
    should_auto_init_db,
)
from .db_bootstrap import (
    ensure_indexes_on_connection as _ensure_indexes_on_connection,
)
from .routers import auth as auth_router
from .routers import dashboard, inventory, orders, reports, users
from .sales_rollups import start_rollup_worker, stop_rollup_worker
from .telemetry import init_telemetry, shutdown_telemetry
from .websockets import (
    init_websockets,
    start_broadcast_worker,
    stop_broadcast_worker,
)

logger = logging.getLogger(__name__)

__all__ = [
    "_ensure_indexes_on_connection",
    "_ensure_postgres_trgm_index",
    "app",
    "ensure_indexes",
    "lifespan",
]


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    get_jwt_secret()
    if should_auto_init_db():
        await asyncio.to_thread(bootstrap_database, engine)
    start_password_executor()
    await start_broadcast_worker()
    await start_rollup_worker(_app)
    try:
        yield
    finally:
        await stop_rollup_worker()
        await stop_broadcast_worker()
        await asyncio.to_thread(shutdown_password_executor)
        await asyncio.to_thread(shutdown_telemetry)


app = FastAPI(
    title="Coffee Shop Ordering System",
    version="1.0.0",
    lifespan=lifespan,
)

# Build CORS origins list
cors_origins = [
    "http://localhost:3000",
    "http://localhost:8000",
    "https://localhost:3000",
    "https://localhost:8000",
]

# Add Codespaces URLs if running in Codespaces
codespace_name = os.getenv("CODESPACE_NAME")
if codespace_name:
    codespace_domain = f"{codespace_name}.app.github.dev"
    cors_origins.extend([
        f"https://{codespace_name}-3000.app.github.dev",
        f"https://{codespace_name}-8000.app.github.dev",
    ])
    # In development with Codespaces, also allow all origins as fallback for forwarded URLs
    cors_origins.append("*")

app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Has-More", "X-Next-Cursor"],
)

app.include_router(auth_router.router, prefix="/api/auth", tags=["Auth"])
app.include_router(dashboard.router, prefix="/api/dashboard", tags=["Dashboard"])
app.include_router(orders.router, prefix="/api/orders", tags=["Orders"])
app.include_router(inventory.router, prefix="/api/inventory", tags=["Inventory"])
app.include_router(reports.router, prefix="/api/reports", tags=["Reports"])
app.include_router(users.router, prefix="/api/users", tags=["Users"])

app.include_router(auth_router.router, prefix="/auth", tags=["Auth"])
app.include_router(dashboard.router, prefix="/dashboard", tags=["Dashboard"])
app.include_router(orders.router, prefix="/orders", tags=["Orders"])
app.include_router(inventory.router, prefix="/inventory", tags=["Inventory"])
app.include_router(reports.router, prefix="/reports", tags=["Reports"])
app.include_router(users.router, prefix="/users", tags=["Users"])

init_websockets(app)
init_telemetry(app, engine, service_version=app.version)
