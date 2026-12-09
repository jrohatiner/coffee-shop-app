import asyncio
import os
import sys
import tempfile
import threading
import time
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event
from sqlalchemy.pool import QueuePool

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from tests.conftest import (  # noqa: E402
    build_test_engine,
    get_configured_database_url,
    reset_test_database,
)

_bootstrap_db_path: str | None = None
if get_configured_database_url() is None:
    _bootstrap_db_fd, _bootstrap_db_path = tempfile.mkstemp(suffix=".db")
    os.close(_bootstrap_db_fd)
    os.environ.setdefault("DATABASE_URL", f"sqlite:///{_bootstrap_db_path}")

import app.database as database_module  # noqa: E402
from app import auth, models  # noqa: E402
from app.database import get_db  # noqa: E402
from app.main import app  # noqa: E402
from app.routers import users as users_router  # noqa: E402

if _bootstrap_db_path and os.path.exists(_bootstrap_db_path):
    try:
        os.remove(_bootstrap_db_path)
    except OSError:
        pass

# Precompute 12-round bcrypt hashes once for fast per-test fixture seeding
MANAGER_HASH = auth.get_password_hash("manager123")
STAFF_HASH = auth.get_password_hash("staff123")


@pytest.fixture()
def pool_env(tmp_path, monkeypatch):
    db_file = tmp_path / "coffee_pool_test.db"
    test_engine = build_test_engine(
        f"sqlite:///{db_file}",
        sqlite_connect_args={"timeout": 30},
        poolclass=QueuePool,
        pool_size=5,
        max_overflow=10,
        pool_timeout=30,
    )

    if test_engine.dialect.name == "sqlite":

        @event.listens_for(test_engine, "connect")
        def _configure_sqlite(dbapi_connection, _connection_record):
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.close()

    monkeypatch.setattr(database_module, "engine", test_engine)
    database_module.SessionLocal.configure(bind=test_engine)
    reset_test_database(test_engine)

    seed_db = database_module.SessionLocal()
    try:
        seed_db.add(
            models.User(
                username="manager",
                hashed_password=MANAGER_HASH,
                is_manager=True,
            )
        )
        seed_db.add(
            models.User(
                username="staff",
                hashed_password=STAFF_HASH,
                is_manager=False,
            )
        )
        seed_db.add(models.Product(name="Espresso", price=3.0, stock=100))
        seed_db.commit()
    finally:
        seed_db.close()

    assert isinstance(test_engine.pool, QueuePool)
    assert test_engine.pool.checkedout() == 0
    try:
        yield test_engine
    finally:
        test_engine.dispose()


def test_login_holds_zero_connections_during_verify_password(pool_env, monkeypatch):
    checkedout_during_verify = []
    original_verify = auth.verify_password

    def spy_verify_password(plain_password: str, hashed_password: str) -> bool:
        checkedout_during_verify.append(pool_env.pool.checkedout())
        return original_verify(plain_password, hashed_password)

    monkeypatch.setattr(auth, "verify_password", spy_verify_password)

    with TestClient(app) as client:
        resp = client.post(
            "/auth/token",
            data={"username": "manager", "password": "manager123"},
        )
        assert resp.status_code == 200
        payload = resp.json()
        assert payload["token_type"] == "bearer"
        assert payload["access_token"]

        me_resp = client.get(
            "/auth/me",
            headers={"Authorization": f"Bearer {payload['access_token']}"},
        )
        assert me_resp.status_code == 200
        assert me_resp.json()["username"] == "manager"

    assert checkedout_during_verify == [0]
    assert pool_env.pool.checkedout() == 0


def test_create_user_holds_zero_connections_during_get_password_hash(
    pool_env, monkeypatch
):
    checkedout_during_hash = []
    original_hash = auth.get_password_hash

    def spy_get_password_hash(password: str) -> str:
        checkedout_during_hash.append(pool_env.pool.checkedout())
        return original_hash(password)

    monkeypatch.setattr(auth, "get_password_hash", spy_get_password_hash)
    monkeypatch.setattr(users_router, "get_password_hash", spy_get_password_hash)

    manager_token = auth.create_access_token({"sub": "manager"})

    with TestClient(app) as client:
        resp = client.post(
            "/users/",
            json={
                "username": "barista_one",
                "password": "barista_pass",
                "is_manager": False,
            },
            headers={"Authorization": f"Bearer {manager_token}"},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["username"] == "barista_one"
        assert body["is_manager"] is False
        assert isinstance(body["id"], int)

        login_resp = client.post(
            "/auth/token",
            data={"username": "barista_one", "password": "barista_pass"},
        )
        assert login_resp.status_code == 200

    assert checkedout_during_hash == [0]
    assert pool_env.pool.checkedout() == 0


def test_login_returns_401_for_invalid_credentials(pool_env, monkeypatch):
    checkedout_during_verify = []
    original_verify = auth.verify_password

    def spy_verify_password(plain_password: str, hashed_password: str) -> bool:
        checkedout_during_verify.append(pool_env.pool.checkedout())
        return original_verify(plain_password, hashed_password)

    monkeypatch.setattr(auth, "verify_password", spy_verify_password)

    with TestClient(app) as client:
        bad_pw = client.post(
            "/auth/token",
            data={"username": "manager", "password": "wrong_password"},
        )
        assert bad_pw.status_code == 401
        assert bad_pw.json()["detail"] == "Incorrect username or password"

        missing_user = client.post(
            "/auth/token",
            data={"username": "nonexistent", "password": "wrong_password"},
        )
        assert missing_user.status_code == 401
        assert missing_user.json()["detail"] == "Incorrect username or password"

    assert checkedout_during_verify == [0]
    assert pool_env.pool.checkedout() == 0


def test_create_user_enforces_403_and_precheck_400(pool_env, monkeypatch):
    hash_calls = []
    original_hash = auth.get_password_hash

    def spy_get_password_hash(password: str) -> str:
        hash_calls.append(password)
        return original_hash(password)

    monkeypatch.setattr(auth, "get_password_hash", spy_get_password_hash)
    monkeypatch.setattr(users_router, "get_password_hash", spy_get_password_hash)

    staff_token = auth.create_access_token({"sub": "staff"})
    manager_token = auth.create_access_token({"sub": "manager"})

    with TestClient(app) as client:
        forbidden = client.post(
            "/users/",
            json={"username": "unauth_user", "password": "pw", "is_manager": False},
            headers={"Authorization": f"Bearer {staff_token}"},
        )
        assert forbidden.status_code == 403
        assert forbidden.json()["detail"] == "Only managers can create users"

        duplicate = client.post(
            "/users/",
            json={"username": "staff", "password": "pw", "is_manager": False},
            headers={"Authorization": f"Bearer {manager_token}"},
        )
        assert duplicate.status_code == 400
        assert duplicate.json()["detail"] == "Username already exists"

    assert hash_calls == []
    assert pool_env.pool.checkedout() == 0


def test_create_user_concurrent_duplicate_returns_400(pool_env, monkeypatch):
    barrier = threading.Barrier(2)
    checkedout_at_barrier = []
    lock = threading.Lock()
    original_hash = auth.get_password_hash

    def synced_get_password_hash(password: str) -> str:
        barrier.wait(timeout=5.0)
        with lock:
            checkedout_at_barrier.append(pool_env.pool.checkedout())
        return original_hash(password)

    monkeypatch.setattr(auth, "get_password_hash", synced_get_password_hash)
    monkeypatch.setattr(users_router, "get_password_hash", synced_get_password_hash)

    manager_token = auth.create_access_token({"sub": "manager"})

    async def run_concurrent_creates():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://test"
        ) as client:
            payload = {
                "username": "concurrent_barista",
                "password": "secret_password",
                "is_manager": False,
            }
            headers = {"Authorization": f"Bearer {manager_token}"}
            return await asyncio.gather(
                client.post("/users/", json=payload, headers=headers),
                client.post("/users/", json=payload, headers=headers),
            )

    responses = asyncio.run(run_concurrent_creates())
    statuses = sorted(r.status_code for r in responses)
    assert statuses == [200, 400]

    error_resp = next(r for r in responses if r.status_code == 400)
    assert error_resp.json()["detail"] == "Username already exists"
    assert checkedout_at_barrier == [0, 0]
    assert pool_env.pool.checkedout() == 0

    check_db = database_module.SessionLocal()
    try:
        count = (
            check_db.query(models.User)
            .filter(models.User.username == "concurrent_barista")
            .count()
        )
        assert count == 1
    finally:
        check_db.close()


def test_inventory_latency_under_16_concurrent_logins(pool_env, monkeypatch):
    entered_verify = 0
    active_verify = 0
    lock = threading.Lock()
    all_logins_hashing = threading.Event()
    checkedout_when_all_hashing = []
    original_verify = auth.verify_password

    def tracked_verify_password(plain_password: str, hashed_password: str) -> bool:
        nonlocal entered_verify, active_verify
        with lock:
            entered_verify += 1
            active_verify += 1
            if entered_verify == 16:
                checkedout_when_all_hashing.append(pool_env.pool.checkedout())
                all_logins_hashing.set()
        try:
            return original_verify(plain_password, hashed_password)
        finally:
            with lock:
                active_verify -= 1

    monkeypatch.setattr(auth, "verify_password", tracked_verify_password)
    manager_token = auth.create_access_token({"sub": "manager"})

    async def run_burst():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://test"
        ) as client:
            # Warm route / connection pool once before timing burst latency
            warm = await client.get(
                "/inventory/",
                headers={"Authorization": f"Bearer {manager_token}"},
            )
            assert warm.status_code == 200

            login_tasks = [
                asyncio.create_task(
                    client.post(
                        "/auth/token",
                        data={"username": "manager", "password": "manager123"},
                    )
                )
                for _ in range(16)
            ]

            reached = await asyncio.to_thread(all_logins_hashing.wait, 5.0)
            assert reached, (
                "Expected all 16 logins to enter verify_password concurrently"
            )

            t0 = time.perf_counter()
            inv_resp = await client.get(
                "/inventory/",
                headers={"Authorization": f"Bearer {manager_token}"},
            )
            inventory_ms = (time.perf_counter() - t0) * 1000.0

            login_responses = await asyncio.gather(*login_tasks)
            return inv_resp, inventory_ms, login_responses

    inv_resp, inventory_ms, login_responses = asyncio.run(run_burst())

    assert inv_resp.status_code == 200
    assert inv_resp.json() == [
        {"id": 1, "name": "Espresso", "price": 3.0, "stock": 100}
    ]
    assert checkedout_when_all_hashing == [0]
    assert inventory_ms < 250.0, (
        "Expected GET /inventory/ to stay fast during 16-login burst, "
        f"got {inventory_ms:.2f} ms"
    )
    assert all(r.status_code == 200 for r in login_responses)
    assert pool_env.pool.checkedout() == 0


def test_dependency_override_get_db_preserved(tmp_path, monkeypatch):
    override_file = tmp_path / "override_pool.db"
    override_engine = build_test_engine(
        f"sqlite:///{override_file}",
        sqlite_connect_args={"timeout": 30},
        poolclass=QueuePool,
        pool_size=5,
        max_overflow=10,
    )
    from sqlalchemy.orm import sessionmaker

    OverrideSession = sessionmaker(
        autocommit=False, autoflush=False, bind=override_engine
    )
    reset_test_database(override_engine)

    seed = OverrideSession()
    try:
        seed.add(
            models.User(
                username="override_mgr",
                hashed_password=MANAGER_HASH,
                is_manager=True,
            )
        )
        seed.commit()
    finally:
        seed.close()

    def override_get_db():
        db = OverrideSession()
        try:
            yield db
        finally:
            db.close()

    assert isinstance(override_engine.pool, QueuePool)
    override_pool = override_engine.pool
    checkedout_samples: list[tuple[str, int]] = []
    orig_verify = auth.verify_password
    orig_hash = auth.get_password_hash

    def _spy_verify(plain: str, hashed: str) -> bool:
        checkedout_samples.append(("verify", override_pool.checkedout()))
        return orig_verify(plain, hashed)

    def _spy_hash(plain: str) -> str:
        checkedout_samples.append(("hash", override_pool.checkedout()))
        return orig_hash(plain)

    monkeypatch.setattr(auth, "verify_password", _spy_verify)
    monkeypatch.setattr(users_router, "get_password_hash", _spy_hash)

    app.dependency_overrides[get_db] = override_get_db
    try:
        with TestClient(app) as client:
            login_res = client.post(
                "/auth/token",
                data={"username": "override_mgr", "password": "manager123"},
            )
            assert login_res.status_code == 200
            token = login_res.json()["access_token"]

            create_res = client.post(
                "/users/",
                json={
                    "username": "override_staff",
                    "password": "pw123",
                    "is_manager": False,
                },
                headers={"Authorization": f"Bearer {token}"},
            )
            assert create_res.status_code == 200
            assert create_res.json()["username"] == "override_staff"
    finally:
        app.dependency_overrides.pop(get_db, None)
        override_engine.dispose()

    assert checkedout_samples == [("verify", 0), ("hash", 0)]


class _PoolAndCommitTracker:
    def __init__(self, engine):
        self.engine = engine
        self.lock = threading.Lock()
        self.checkouts = 0
        self.commits = 0
        self._committed_conns: set[int] = set()
        self.post_commit_selects: list[str] = []

    def reset(self) -> None:
        with self.lock:
            self.checkouts = 0
            self.commits = 0
            self._committed_conns.clear()
            self.post_commit_selects.clear()

    def _on_checkout(self, dbapi_conn, _conn_record, _conn_proxy) -> None:
        with self.lock:
            self.checkouts += 1
            self._committed_conns.discard(id(dbapi_conn))

    def _on_checkin(self, dbapi_conn, _conn_record) -> None:
        if dbapi_conn is not None:
            with self.lock:
                self._committed_conns.discard(id(dbapi_conn))

    def _on_commit(self, conn) -> None:
        dbapi_conn = conn.connection.dbapi_connection
        with self.lock:
            self.commits += 1
            if dbapi_conn is not None:
                self._committed_conns.add(id(dbapi_conn))

    def _on_before_cursor_execute(
        self, conn, _cursor, statement, _params, _context, _executemany
    ) -> None:
        stripped = statement.lstrip().upper()
        dbapi_conn = conn.connection.dbapi_connection
        with self.lock:
            if (
                dbapi_conn is not None
                and id(dbapi_conn) in self._committed_conns
                and stripped.startswith("SELECT")
            ):
                self.post_commit_selects.append(statement)

    def __enter__(self):
        self.reset()
        event.listen(self.engine, "checkout", self._on_checkout)
        event.listen(self.engine, "checkin", self._on_checkin)
        event.listen(self.engine, "commit", self._on_commit)
        event.listen(
            self.engine, "before_cursor_execute", self._on_before_cursor_execute
        )
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        event.remove(self.engine, "checkout", self._on_checkout)
        event.remove(self.engine, "checkin", self._on_checkin)
        event.remove(self.engine, "commit", self._on_commit)
        event.remove(
            self.engine, "before_cursor_execute", self._on_before_cursor_execute
        )


def test_single_phase_endpoints_execute_one_checkout_and_zero_post_commit_selects(
    pool_env, monkeypatch
):
    from app.websockets import sio

    async def _noop_emit(*_args, **_kwargs):
        return None

    monkeypatch.setattr(sio, "emit", _noop_emit)
    headers = {
        "Authorization": f"Bearer {auth.create_access_token({'sub': 'manager'})}"
    }

    with _PoolAndCommitTracker(pool_env) as tracker, TestClient(app) as client:
        # Invalid bearer tokens fail before checking out any pooled DB connection
        bad_headers = {"Authorization": "Bearer invalid.jwt.token"}
        tracker.reset()
        assert client.get("/orders/", headers=bad_headers).status_code == 401
        assert tracker.checkouts == 0

        tracker.reset()
        bad_post = client.post(
            "/inventory/",
            json={"name": "X", "price": 1.0, "stock": 1},
            headers=bad_headers,
        )
        assert bad_post.status_code == 401
        assert tracker.checkouts == 0

        # Sync read endpoints: 1 checkout each
        for path in (
            "/auth/me",
            "/dashboard/summary",
            "/reports/daily",
            "/inventory/",
            "/users/",
        ):
            tracker.reset()
            resp = client.get(path, headers=headers)
            assert resp.status_code == 200
            assert tracker.checkouts == 1, f"{path} used {tracker.checkouts} checkouts"
            assert tracker.post_commit_selects == []

        # POST /inventory/: 1 checkout, 0 post-commit SELECTs
        tracker.reset()
        inv_post = client.post(
            "/inventory/",
            json={"name": "Pour Over", "price": 4.5, "stock": 30},
            headers=headers,
        )
        assert inv_post.status_code == 201
        created_prod = inv_post.json()
        assert created_prod["name"] == "Pour Over"
        assert isinstance(created_prod["id"], int)
        assert tracker.checkouts == 1
        assert tracker.commits == 1
        assert tracker.post_commit_selects == []

        # PUT /inventory/{product_id}: 1 checkout, 0 post-commit SELECTs
        tracker.reset()
        inv_put = client.put(
            f"/inventory/{created_prod['id']}",
            json={"name": "Pour Over Reserve", "price": 5.0, "stock": 25},
            headers=headers,
        )
        assert inv_put.status_code == 200
        assert inv_put.json() == {
            "id": created_prod["id"],
            "name": "Pour Over Reserve",
            "price": 5.0,
            "stock": 25,
        }
        assert tracker.checkouts == 1
        assert tracker.commits == 1
        assert tracker.post_commit_selects == []

        # POST /orders/: 1 checkout, 0 post-commit SELECTs
        tracker.reset()
        ord_post = client.post(
            "/orders/",
            json={"status": "pending", "items": [{"product_id": 1, "quantity": 2}]},
            headers=headers,
        )
        assert ord_post.status_code == 200
        order_id = ord_post.json()["id"]
        assert tracker.checkouts == 1
        assert tracker.commits == 1
        assert tracker.post_commit_selects == []

        # GET /orders/ and GET /orders/{order_id}: 1 checkout each
        tracker.reset()
        ord_list = client.get("/orders/", headers=headers)
        assert ord_list.status_code == 200
        assert len(ord_list.json()) == 1
        assert tracker.checkouts == 1

        tracker.reset()
        ord_get = client.get(f"/orders/{order_id}", headers=headers)
        assert ord_get.status_code == 200
        assert tracker.checkouts == 1

        # PUT /orders/{order_id}: 1 checkout, 0 post-commit SELECTs
        tracker.reset()
        ord_put = client.put(
            f"/orders/{order_id}",
            params={"status": "in_progress"},
            headers=headers,
        )
        assert ord_put.status_code == 200
        updated_order = ord_put.json()
        assert updated_order["id"] == order_id
        assert updated_order["status"] == "in_progress"
        assert len(updated_order["items"]) == 1
        assert updated_order["items"][0]["product"]["name"] == "Espresso"
        assert tracker.checkouts == 1
        assert tracker.commits == 1
        assert tracker.post_commit_selects == []

        # POST /orders/{order_id}/cancel: 1 checkout, 0 post-commit SELECTs
        tracker.reset()
        ord_cancel = client.post(f"/orders/{order_id}/cancel", headers=headers)
        assert ord_cancel.status_code == 200
        assert ord_cancel.json()["status"] == "cancelled"
        assert tracker.checkouts == 1
        assert tracker.commits == 1
        assert tracker.post_commit_selects == []

        # DELETE /inventory/{product_id}: 1 checkout, 0 post-commit SELECTs
        tracker.reset()
        inv_del = client.delete(f"/inventory/{created_prod['id']}", headers=headers)
        assert inv_del.status_code == 200
        assert tracker.checkouts == 1
        assert tracker.commits == 1
        assert tracker.post_commit_selects == []

    assert pool_env.pool.checkedout() == 0


def test_post_commit_select_detector_catches_same_and_new_checkout_selects(
    pool_env, monkeypatch
):
    """Ensure instrumentation detects post-commit SELECTs even across new checkouts."""
    post_commit_after_commit: list[str] = []
    saw_commit = False

    def _on_commit(_conn):
        nonlocal saw_commit
        saw_commit = True

    def _on_exec(_conn, _cursor, statement, _params, _context, _executemany):
        if saw_commit and statement.lstrip().upper().startswith("SELECT"):
            post_commit_after_commit.append(statement)

    event.listen(pool_env, "commit", _on_commit)
    event.listen(pool_env, "before_cursor_execute", _on_exec)
    try:
        manager_token = auth.create_access_token({"sub": "manager"})
        headers = {"Authorization": f"Bearer {manager_token}"}

        with _PoolAndCommitTracker(pool_env) as tracker, TestClient(app) as client:
            # 1. POST /users/: 2 checkouts, 0 held in bcrypt, 0 post-commit SELECTs
            checkedout_during_hash: list[int] = []
            orig_hash = auth.get_password_hash

            def _spy_hash(password: str) -> str:
                checkedout_during_hash.append(pool_env.pool.checkedout())
                return orig_hash(password)

            monkeypatch.setattr(users_router, "get_password_hash", _spy_hash)
            saw_commit = False
            post_commit_after_commit.clear()
            tracker.reset()
            user_resp = client.post(
                "/users/",
                json={
                    "username": "two_checkout_staff",
                    "password": "pw123",
                    "is_manager": False,
                },
                headers=headers,
            )
            assert user_resp.status_code == 200
            created_user = user_resp.json()
            assert created_user["username"] == "two_checkout_staff"
            assert isinstance(created_user["id"], int)
            assert checkedout_during_hash == [0]
            assert tracker.checkouts == 2
            assert tracker.commits == 1
            assert tracker.post_commit_selects == []
            assert post_commit_after_commit == []

            # 2. Inventory & order mutations execute 0 post-commit SELECTs
            prod_resp = client.post(
                "/orders/",
                json={"status": "pending", "items": [{"product_id": 1, "quantity": 1}]},
                headers=headers,
            )
            assert prod_resp.status_code == 200
            oid = prod_resp.json()["id"]

            for call_fn in (
                lambda: client.post(
                    "/inventory/",
                    json={"name": "Matcha", "price": 5.0, "stock": 15},
                    headers=headers,
                ),
                lambda: client.put(
                    "/inventory/1",
                    json={"name": "Espresso", "price": 3.25, "stock": 95},
                    headers=headers,
                ),
                lambda: client.put(
                    f"/orders/{oid}",
                    params={"status": "completed"},
                    headers=headers,
                ),
            ):
                saw_commit = False
                post_commit_after_commit.clear()
                tracker.reset()
                r = call_fn()
                assert r.status_code in (200, 201)
                assert tracker.checkouts == 1
                assert tracker.commits == 1
                assert post_commit_after_commit == []
    finally:
        event.remove(pool_env, "commit", _on_commit)
        event.remove(pool_env, "before_cursor_execute", _on_exec)


def test_20_request_put_inventory_burst_executes_20_checkouts(pool_env, monkeypatch):
    from app.websockets import flush_broadcast_queue, sio

    async def _noop_emit(*_args, **_kwargs):
        return None

    monkeypatch.setattr(sio, "emit", _noop_emit)

    seed_db = database_module.SessionLocal()
    try:
        extra_products = [
            models.Product(name=f"Burst Product {idx}", price=3.5, stock=50)
            for idx in range(2, 21)
        ]
        seed_db.add_all(extra_products)
        seed_db.commit()
        product_ids = [
            p.id
            for p in seed_db.query(models.Product).order_by(models.Product.id).all()
        ]
    finally:
        seed_db.close()

    assert len(product_ids) == 20
    headers = {
        "Authorization": f"Bearer {auth.create_access_token({'sub': 'manager'})}"
    }

    async def _run_burst():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://test"
        ) as client:
            responses = await asyncio.gather(
                *[
                    client.put(
                        f"/inventory/{pid}",
                        json={
                            "name": f"Updated Burst Product {pid}",
                            "price": 4.25,
                            "stock": 60 + pid,
                        },
                        headers=headers,
                    )
                    for pid in product_ids
                ]
            )
            await flush_broadcast_queue()
            return responses

    with _PoolAndCommitTracker(pool_env) as tracker:
        responses = asyncio.run(_run_burst())
        assert all(r.status_code == 200 for r in responses)
        assert tracker.checkouts == 20
        assert tracker.commits == 20
        assert tracker.post_commit_selects == []

    assert pool_env.pool.checkedout() == 0


def test_delete_user_revokes_bearer_token_on_very_next_request(pool_env, monkeypatch):
    from app.websockets import sio

    async def _noop_emit(*_args, **_kwargs):
        return None

    monkeypatch.setattr(sio, "emit", _noop_emit)

    manager_headers = {
        "Authorization": f"Bearer {auth.create_access_token({'sub': 'manager'})}"
    }

    with _PoolAndCommitTracker(pool_env) as tracker, TestClient(app) as client:
        create_res = client.post(
            "/users/",
            json={
                "username": "temp_staff",
                "password": "temp_password",
                "is_manager": False,
            },
            headers=manager_headers,
        )
        assert create_res.status_code == 200
        temp_user_id = create_res.json()["id"]

        login_res = client.post(
            "/auth/token",
            data={"username": "temp_staff", "password": "temp_password"},
        )
        assert login_res.status_code == 200
        temp_headers = {"Authorization": f"Bearer {login_res.json()['access_token']}"}

        # Before deletion, both sync and async protected routes succeed
        assert client.get("/orders/", headers=temp_headers).status_code == 200
        assert client.get("/auth/me", headers=temp_headers).status_code == 200

        # Delete staff account on a single shared checkout
        tracker.reset()
        del_res = client.delete(f"/users/{temp_user_id}", headers=manager_headers)
        assert del_res.status_code == 200
        assert del_res.json() == {"detail": "User deleted"}
        assert tracker.checkouts == 1
        assert tracker.commits == 1

        # Very next API requests (both sync and async) return HTTP 401 immediately
        next_sync = client.get("/orders/", headers=temp_headers)
        assert next_sync.status_code == 401
        assert next_sync.json()["detail"] == "Could not validate credentials"

        next_me = client.get("/auth/me", headers=temp_headers)
        assert next_me.status_code == 401

        next_async = client.post(
            "/orders/",
            json={"status": "pending", "items": [{"product_id": 1, "quantity": 1}]},
            headers=temp_headers,
        )
        assert next_async.status_code == 401
        assert next_async.json()["detail"] == "Could not validate credentials"

    assert pool_env.pool.checkedout() == 0


def test_auth_and_create_user_execute_on_dedicated_pool_with_zero_anyio_tokens(
    pool_env, monkeypatch
):
    import anyio.to_thread

    observations: list[tuple[str, str, int, int]] = []
    original_verify = auth.verify_password
    original_hash = auth.get_password_hash
    active_limiter: list[anyio.CapacityLimiter] = []

    def spy_verify(plain_password: str, hashed_password: str) -> bool:
        borrowed = int(active_limiter[0].borrowed_tokens)
        observations.append(
            (
                "verify",
                threading.current_thread().name,
                borrowed,
                pool_env.pool.checkedout(),
            )
        )
        return original_verify(plain_password, hashed_password)

    def spy_hash(password: str) -> str:
        borrowed = int(active_limiter[0].borrowed_tokens)
        observations.append(
            (
                "hash",
                threading.current_thread().name,
                borrowed,
                pool_env.pool.checkedout(),
            )
        )
        return original_hash(password)

    # Patch only auth.* (not users_router.*) to also verify dynamic lookup on auth
    monkeypatch.setattr(auth, "verify_password", spy_verify)
    monkeypatch.setattr(auth, "get_password_hash", spy_hash)

    async def run_checks():
        active_limiter.append(anyio.to_thread.current_default_thread_limiter())
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://test"
        ) as client:
            login_resp = await client.post(
                "/auth/token",
                data={"username": "manager", "password": "manager123"},
            )
            assert login_resp.status_code == 200
            token = login_resp.json()["access_token"]

            create_resp = await client.post(
                "/users/",
                json={
                    "username": "isolated_pool_barista",
                    "password": "barista_password_123",
                    "is_manager": False,
                },
                headers={"Authorization": f"Bearer {token}"},
            )
            assert create_resp.status_code == 200
            assert create_resp.json()["username"] == "isolated_pool_barista"

    asyncio.run(run_checks())

    assert len(observations) == 2
    for kind, thread_name, borrowed_tokens, db_checkedout in observations:
        assert thread_name.startswith(auth.BCRYPT_THREAD_NAME_PREFIX), (
            f"Expected {kind} to run on {auth.BCRYPT_THREAD_NAME_PREFIX}*, "
            f"got {thread_name!r}"
        )
        assert borrowed_tokens == 0
        assert db_checkedout == 0
    assert [obs[0] for obs in observations] == ["verify", "hash"]
    assert pool_env.pool.checkedout() == 0


def test_orders_and_inventory_p95_latency_under_60_concurrent_logins(
    pool_env, monkeypatch
):
    import anyio.to_thread

    seed_db = database_module.SessionLocal()
    try:
        mgr = seed_db.query(models.User).filter_by(username="manager").one()
        prod = seed_db.query(models.Product).filter_by(name="Espresso").one()
        order = models.Order(user_id=mgr.id, status="pending")
        seed_db.add(order)
        seed_db.flush()
        seed_db.add(models.OrderItem(order_id=order.id, product_id=prod.id, quantity=2))
        seed_db.commit()
    finally:
        seed_db.close()

    lock = threading.Lock()
    active_verify = 0
    peak_active_verify = 0
    verify_threads: set[str] = set()
    checkedout_during_verify: list[int] = []
    original_verify = auth.verify_password

    def tracked_verify(plain_password: str, hashed_password: str) -> bool:
        nonlocal active_verify, peak_active_verify
        with lock:
            active_verify += 1
            if active_verify > peak_active_verify:
                peak_active_verify = active_verify
            verify_threads.add(threading.current_thread().name)
            checkedout_during_verify.append(pool_env.pool.checkedout())
        try:
            return original_verify(plain_password, hashed_password)
        finally:
            with lock:
                active_verify -= 1

    monkeypatch.setattr(auth, "verify_password", tracked_verify)
    manager_token = auth.create_access_token({"sub": "manager"})
    headers = {"Authorization": f"Bearer {manager_token}"}

    async def timed_read(client: httpx.AsyncClient, path: str, delay_s: float) -> float:
        await asyncio.sleep(delay_s)
        t0 = time.perf_counter()
        resp = await client.get(path, headers=headers)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        assert resp.status_code == 200
        return elapsed_ms

    async def run_60_login_burst():
        limiter = anyio.to_thread.current_default_thread_limiter()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://test"
        ) as client:
            assert (await client.get("/orders/", headers=headers)).status_code == 200
            assert (await client.get("/inventory/", headers=headers)).status_code == 200

            login_tasks = [
                asyncio.create_task(
                    client.post(
                        "/auth/token",
                        data={"username": "manager", "password": "manager123"},
                    )
                )
                for _ in range(60)
            ]

            for _ in range(100):
                if auth.get_password_pool_stats()["in_flight"] >= 40:
                    break
                await asyncio.sleep(0.005)

            # Wait briefly for in-flight DB user lookups to settle into bcrypt queue
            for _ in range(40):
                if limiter.borrowed_tokens == 0:
                    break
                await asyncio.sleep(0.005)

            borrowed_snapshot = int(limiter.borrowed_tokens)
            pool_stats_snapshot = auth.get_password_pool_stats()

            order_probes = [
                asyncio.create_task(timed_read(client, "/orders/", idx * 0.04))
                for idx in range(20)
            ]
            inventory_probes = [
                asyncio.create_task(timed_read(client, "/inventory/", idx * 0.04))
                for idx in range(20)
            ]

            orders_ms = await asyncio.gather(*order_probes)
            inventory_ms = await asyncio.gather(*inventory_probes)
            login_responses = await asyncio.gather(*login_tasks)
            return (
                borrowed_snapshot,
                pool_stats_snapshot,
                orders_ms,
                inventory_ms,
                login_responses,
            )

    (
        borrowed_snapshot,
        pool_stats_snapshot,
        orders_ms,
        inventory_ms,
        login_responses,
    ) = asyncio.run(run_60_login_burst())

    orders_p95 = sorted(orders_ms)[int(len(orders_ms) * 0.95) - 1]
    inventory_p95 = sorted(inventory_ms)[int(len(inventory_ms) * 0.95) - 1]

    assert all(r.status_code == 200 for r in login_responses)
    assert borrowed_snapshot == 0
    assert pool_stats_snapshot["in_flight"] >= 40
    assert peak_active_verify <= auth.BCRYPT_MAX_WORKERS
    assert all(
        name.startswith(auth.BCRYPT_THREAD_NAME_PREFIX) for name in verify_threads
    )
    assert orders_p95 < 250.0, (
        f"Expected GET /orders/ p95 < 250 ms under 60 logins, got {orders_p95:.2f} ms"
    )
    assert inventory_p95 < 250.0, (
        "Expected GET /inventory/ p95 < 250 ms under 60 logins, "
        f"got {inventory_p95:.2f} ms"
    )
    assert pool_env.pool.checkedout() == 0


def test_delete_user_revokes_bearer_token_on_very_next_request(pool_env, monkeypatch):
    from app.websockets import sio

    async def _noop_emit(*_args, **_kwargs):
        return None

    monkeypatch.setattr(sio, "emit", _noop_emit)

    manager_headers = {
        "Authorization": f"Bearer {auth.create_access_token({'sub': 'manager'})}"
    }

    with _PoolAndCommitTracker(pool_env) as tracker, TestClient(app) as client:
        create_res = client.post(
            "/users/",
            json={
                "username": "temp_staff",
                "password": "temp_password",
                "is_manager": False,
            },
            headers=manager_headers,
        )
        assert create_res.status_code == 200
        temp_user_id = create_res.json()["id"]

        login_res = client.post(
            "/auth/token",
            data={"username": "temp_staff", "password": "temp_password"},
        )
        assert login_res.status_code == 200
        temp_headers = {"Authorization": f"Bearer {login_res.json()['access_token']}"}

        # Before deletion, both sync and async protected routes succeed
        assert client.get("/orders/", headers=temp_headers).status_code == 200
        assert client.get("/auth/me", headers=temp_headers).status_code == 200

        # Delete staff account on a single shared checkout
        tracker.reset()
        del_res = client.delete(f"/users/{temp_user_id}", headers=manager_headers)
        assert del_res.status_code == 200
        assert del_res.json() == {"detail": "User deleted"}
        assert tracker.checkouts == 1
        assert tracker.commits == 1

        # Very next API requests (both sync and async) return HTTP 401 immediately
        next_sync = client.get("/orders/", headers=temp_headers)
        assert next_sync.status_code == 401
        assert next_sync.json()["detail"] == "Could not validate credentials"

        next_me = client.get("/auth/me", headers=temp_headers)
        assert next_me.status_code == 401

        next_async = client.post(
            "/orders/",
            json={"status": "pending", "items": [{"product_id": 1, "quantity": 1}]},
            headers=temp_headers,
        )
        assert next_async.status_code == 401
        assert next_async.json()["detail"] == "Could not validate credentials"

    assert pool_env.pool.checkedout() == 0


def test_authentication_backlog_cap_returns_503_on_overflow(pool_env, monkeypatch):
    auth.shutdown_password_executor()
    monkeypatch.setattr(auth, "BCRYPT_MAX_WORKERS", 2)
    monkeypatch.setattr(auth, "BCRYPT_MAX_QUEUE_SIZE", 2)

    workers_occupied = threading.Barrier(2)
    both_workers_pinned = threading.Event()
    release_workers = threading.Event()
    original_verify = auth.verify_password

    def blocking_verify(plain_password: str, hashed_password: str) -> bool:
        if not both_workers_pinned.is_set():
            try:
                if workers_occupied.wait(timeout=5.0) == 0:
                    both_workers_pinned.set()
                else:
                    both_workers_pinned.wait(timeout=5.0)
            except threading.BrokenBarrierError:
                pass
            release_workers.wait(timeout=5.0)
        return original_verify(plain_password, hashed_password)

    monkeypatch.setattr(auth, "verify_password", blocking_verify)
    manager_token = auth.create_access_token({"sub": "manager"})
    headers = {"Authorization": f"Bearer {manager_token}"}

    async def exercise_cap():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://test"
        ) as client:
            # Fill 2 active worker slots + 2 queued backlog slots (total capacity = 4)
            admitted_tasks = [
                asyncio.create_task(
                    client.post(
                        "/auth/token",
                        data={"username": "manager", "password": "manager123"},
                    )
                )
                for _ in range(4)
            ]

            pinned = await asyncio.to_thread(both_workers_pinned.wait, 5.0)
            assert pinned, "Expected 2 dedicated workers to be occupied"

            for _ in range(100):
                if auth.get_password_pool_stats()["in_flight"] == 4:
                    break
                await asyncio.sleep(0.005)
            assert auth.get_password_pool_stats()["in_flight"] == 4
            assert auth.get_password_pool_stats()["queued"] == 2

            # 5th login and concurrent user-creation exceed backlog cap -> HTTP 503
            overflow_login = await client.post(
                "/auth/token",
                data={"username": "manager", "password": "manager123"},
            )
            assert overflow_login.status_code == 503
            assert overflow_login.headers.get("retry-after") == "1"

            overflow_create = await client.post(
                "/users/",
                json={
                    "username": "overflow_staff",
                    "password": "pw123",
                    "is_manager": False,
                },
                headers=headers,
            )
            assert overflow_create.status_code == 503

            # Non-auth endpoints remain completely unblocked
            inv_resp = await client.get("/inventory/", headers=headers)
            assert inv_resp.status_code == 200

            release_workers.set()
            admitted_responses = await asyncio.gather(*admitted_tasks)
            assert all(r.status_code == 200 for r in admitted_responses)
            assert auth.get_password_pool_stats()["in_flight"] == 0

            # Subsequent auth requests succeed normally after backlog drains
            recovered = await client.post(
                "/auth/token",
                data={"username": "manager", "password": "manager123"},
            )
            assert recovered.status_code == 200

    try:
        asyncio.run(exercise_cap())
    finally:
        release_workers.set()
        auth.shutdown_password_executor()


def test_lifespan_cleanly_shuts_down_and_recreates_password_executor(pool_env):
    auth.shutdown_password_executor()
    assert auth.get_password_pool_stats()["active_executor"] == 0

    with TestClient(app) as client:
        assert auth.get_password_pool_stats()["active_executor"] == 1
        assert auth._password_pool_bucket is not None
        first_executor = auth._password_pool_bucket.executor
        res = client.post(
            "/auth/token",
            data={"username": "manager", "password": "manager123"},
        )
        assert res.status_code == 200

    assert auth.get_password_pool_stats()["active_executor"] == 0
    assert first_executor._shutdown is True

    with TestClient(app) as client:
        assert auth.get_password_pool_stats()["active_executor"] == 1
        assert auth._password_pool_bucket is not None
        second_executor = auth._password_pool_bucket.executor
        assert second_executor is not first_executor
        res = client.post(
            "/auth/token",
            data={"username": "manager", "password": "manager123"},
        )
        assert res.status_code == 200

    assert auth.get_password_pool_stats()["active_executor"] == 0
    assert second_executor._shutdown is True
