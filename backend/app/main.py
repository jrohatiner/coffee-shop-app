import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import inspect
from sqlalchemy.engine import Connection, Engine

from .auth import get_jwt_secret
from .database import Base, engine
from .routers import auth as auth_router
from .routers import dashboard, inventory, orders, reports, users
from .websockets import (
    init_websockets,
    start_broadcast_worker,
    stop_broadcast_worker,
)


def _ensure_indexes_on_connection(conn: Connection) -> None:
    inspector = inspect(conn)
    tables_by_schema: dict[str | None, set[str]] = {}
    for table in Base.metadata.tables.values():
        if table.schema not in tables_by_schema:
            tables_by_schema[table.schema] = set(
                inspector.get_table_names(schema=table.schema)
            )
        if table.name not in tables_by_schema[table.schema]:
            continue

        existing_index_names = {
            idx["name"]
            for idx in inspector.get_indexes(table.name, schema=table.schema)
            if idx.get("name") is not None
        }
        for index in table.indexes:
            if index.name is None:
                index.create(bind=conn, checkfirst=True)
            elif index.name not in existing_index_names:
                index.create(bind=conn, checkfirst=False)
                existing_index_names.add(index.name)


def ensure_indexes(bind_engine: Engine | Connection = engine) -> None:
    if isinstance(bind_engine, Connection):
        if bind_engine.in_transaction():
            _ensure_indexes_on_connection(bind_engine)
        else:
            with bind_engine.begin():
                _ensure_indexes_on_connection(bind_engine)
    else:
        with bind_engine.begin() as conn:
            _ensure_indexes_on_connection(conn)


with engine.begin() as conn:
    Base.metadata.create_all(bind=conn)
    ensure_indexes(bind_engine=conn)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    get_jwt_secret()
    await start_broadcast_worker()
    try:
        yield
    finally:
        await stop_broadcast_worker()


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
    expose_headers=["X-Has-More"],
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
