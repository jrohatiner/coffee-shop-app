import asyncio
import json
import os
import socket
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import httpx  # noqa: E402
import pytest  # noqa: E402
import uvicorn  # noqa: E402
import websockets  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import event  # noqa: E402
from sqlalchemy.pool import QueuePool  # noqa: E402

from tests.harness import (  # noqa: E402
    bind_app_database,
    build_test_engine,
    create_user,
    get_configured_database_url,
    reset_test_database,
)

_WS_TEMP_DIR: tempfile.TemporaryDirectory[str] | None = None
_WS_SQLITE_URL: str | None = None
if get_configured_database_url() is None:
    _WS_TEMP_DIR = tempfile.TemporaryDirectory(prefix="coffee_ws_test_")
    _WS_SQLITE_URL = f"sqlite:///{Path(_WS_TEMP_DIR.name) / 'ws_test.db'}"
    os.environ.setdefault("DATABASE_URL", _WS_SQLITE_URL)
os.environ.setdefault("JWT_SECRET", "test_jwt_secret")

from app import auth, database, models  # noqa: E402
from app import websockets as websockets_module  # noqa: E402
from app.main import app  # noqa: E402

test_engine = (
    build_test_engine(
        _WS_SQLITE_URL,
        sqlite_connect_args={"timeout": 30.0},
        poolclass=QueuePool,
        pool_size=20,
        max_overflow=20,
    )
    if _WS_SQLITE_URL is not None
    else build_test_engine("sqlite://")
)
if test_engine.dialect.name == "sqlite":

    @event.listens_for(test_engine, "connect")
    def _configure_ws_sqlite_wal(
        dbapi_connection: Any, _connection_record: Any
    ) -> None:
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA synchronous=NORMAL")
            cursor.execute("PRAGMA busy_timeout=30000")
        finally:
            cursor.close()


_MANAGER_HASH = auth.get_password_hash("manager123")


@pytest.fixture(scope="session", autouse=True)
def _dispose_ws_test_engine():
    yield
    test_engine.dispose()
    if _WS_TEMP_DIR is not None:
        _WS_TEMP_DIR.cleanup()


@pytest.fixture(autouse=True)
def reset_db(monkeypatch):
    monkeypatch.setattr(websockets_module, "_fastapi_app", app)
    with bind_app_database(test_engine) as session_local:
        reset_test_database(test_engine)
        db = session_local()
        try:
            create_user(
                db,
                "manager",
                hashed_password=_MANAGER_HASH,
                is_manager=True,
            )
        finally:
            db.close()
        yield


@pytest.fixture
def live_server():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]

    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    base_url = f"http://127.0.0.1:{port}"
    for _ in range(50):
        try:
            res = httpx.get(f"{base_url}/ws/socket.io/?EIO=4&transport=polling")
            if res.status_code == 200:
                break
        except Exception:
            pass
        time.sleep(0.05)

    try:
        yield base_url, port
    finally:
        server.should_exit = True
        thread.join(timeout=5)


def test_engineio_polling_handshake_and_unknown_path():
    with TestClient(app) as client:
        res = client.get(
            "/ws/socket.io/?EIO=4&transport=polling",
            headers={"Origin": "http://localhost:3000"},
        )
        assert res.status_code == 200
        assert res.text.startswith("0{")
        packet = json.loads(res.text[1:])
        assert "sid" in packet
        assert "websocket" in packet["upgrades"]
        assert res.headers.get_list("access-control-allow-origin") == [
            "http://localhost:3000"
        ]

        not_found = client.get("/ws/other")
        assert not_found.status_code == 404


def test_engineio_polling_to_websocket_upgrade_and_live_broadcasts(live_server):
    base_url, port = live_server

    async def run_scenario():
        async with httpx.AsyncClient(base_url=base_url) as http_client:
            # Authenticate REST client first to obtain JWT for Socket.IO handshake
            token_res = await http_client.post(
                "/auth/token",
                data={"username": "manager", "password": "manager123"},
            )
            assert token_res.status_code == 200
            access_token = token_res.json()["access_token"]
            headers = {"Authorization": f"Bearer {access_token}"}

            # 1. Engine.IO polling handshake -> 200 OK open packet
            open_res = await http_client.get("/ws/socket.io/?EIO=4&transport=polling")
            assert open_res.status_code == 200
            assert open_res.text.startswith("0{")
            sid = json.loads(open_res.text[1:])["sid"]

            # 2. Connect to Socket.IO default '/' namespace over polling with token
            post_res = await http_client.post(
                f"/ws/socket.io/?EIO=4&transport=polling&sid={sid}",
                content=f"40{json.dumps({'token': access_token})}",
                headers={"Content-Type": "text/plain"},
            )
            assert post_res.status_code == 200

            poll_res = await http_client.get(
                f"/ws/socket.io/?EIO=4&transport=polling&sid={sid}"
            )
            assert poll_res.status_code == 200
            assert "40{" in poll_res.text

            # 3. Upgrade cleanly from HTTP polling to WebSocket
            ws_url = f"ws://127.0.0.1:{port}/ws/socket.io/?EIO=4&transport=websocket&sid={sid}"
            async with websockets.connect(ws_url) as ws:
                await ws.send("2probe")
                probe_reply = await asyncio.wait_for(ws.recv(), timeout=2)
                assert probe_reply == "3probe"
                await ws.send("5")

                prod_res = await http_client.post(
                    "/inventory/",
                    json={"name": "Cold Brew Concentrate", "price": 5.25, "stock": 20},
                    headers=headers,
                )
                assert prod_res.status_code == 201
                prod_id = prod_res.json()["id"]

                temp_res = await http_client.post(
                    "/inventory/",
                    json={"name": "Seasonal Syrup", "price": 1.5, "stock": 10},
                    headers=headers,
                )
                assert temp_res.status_code == 201
                temp_id = temp_res.json()["id"]

                upd_res = await http_client.put(
                    f"/inventory/{prod_id}",
                    json={"name": "Cold Brew Concentrate", "price": 5.25, "stock": 25},
                    headers=headers,
                )
                assert upd_res.status_code == 200

                del_res = await http_client.delete(
                    f"/inventory/{temp_id}",
                    headers=headers,
                )
                assert del_res.status_code == 200

                order_res = await http_client.post(
                    "/orders/",
                    json={
                        "status": "pending",
                        "items": [{"product_id": prod_id, "quantity": 2}],
                    },
                    headers=headers,
                )
                assert order_res.status_code == 200
                order_id = order_res.json()["id"]

                cancel_res = await http_client.post(
                    f"/orders/{order_id}/cancel",
                    headers=headers,
                )
                assert cancel_res.status_code == 200

                events: list[Any] = []
                deadline = time.monotonic() + 3.0
                while len(events) < 8 and time.monotonic() < deadline:
                    raw = await asyncio.wait_for(ws.recv(), timeout=2)
                    if raw == "2":
                        await ws.send("3")
                    elif isinstance(raw, str) and raw.startswith("42"):
                        events.append(json.loads(raw[2:]))

                event_names = [e[0] for e in events]
                assert event_names.count("stock_update") == 6
                assert event_names.count("new_order") == 1
                assert event_names.count("order_cancelled") == 1
                stock_payloads = [e[1] for e in events if e[0] == "stock_update"]
                assert stock_payloads == [
                    {
                        "updated": [
                            {
                                "id": prod_id,
                                "name": "Cold Brew Concentrate",
                                "price": 5.25,
                                "stock": 20,
                            }
                        ],
                        "deleted_ids": [],
                    },
                    {
                        "updated": [
                            {
                                "id": temp_id,
                                "name": "Seasonal Syrup",
                                "price": 1.5,
                                "stock": 10,
                            }
                        ],
                        "deleted_ids": [],
                    },
                    {
                        "updated": [
                            {
                                "id": prod_id,
                                "name": "Cold Brew Concentrate",
                                "price": 5.25,
                                "stock": 25,
                            }
                        ],
                        "deleted_ids": [],
                    },
                    {
                        "updated": [],
                        "deleted_ids": [temp_id],
                    },
                    {
                        "updated": [
                            {
                                "id": prod_id,
                                "name": "Cold Brew Concentrate",
                                "price": 5.25,
                                "stock": 23,
                            }
                        ],
                        "deleted_ids": [],
                    },
                    {
                        "updated": [
                            {
                                "id": prod_id,
                                "name": "Cold Brew Concentrate",
                                "price": 5.25,
                                "stock": 25,
                            }
                        ],
                        "deleted_ids": [],
                    },
                ]
                cancelled_payload = next(
                    e[1] for e in events if e[0] == "order_cancelled"
                )
                assert cancelled_payload == {
                    "id": order_id,
                    "status": "cancelled",
                    "created_at": cancel_res.json()["created_at"],
                    "total_price": 10.5,
                    "order_id": order_id,
                }

    asyncio.run(run_scenario())


async def _connect_ws_client(
    http_client: httpx.AsyncClient,
    port: int,
    *,
    token: str | None = None,
    auth_header: str | None = None,
    query_view: str | None = None,
    auth_view: str | None = None,
) -> tuple[str, str, Any]:
    view_qs = f"&view={query_view}" if query_view else ""
    req_headers: dict[str, str] = {}
    if auth_header is not None:
        req_headers["Authorization"] = auth_header

    open_res = await http_client.get(
        f"/ws/socket.io/?EIO=4&transport=polling{view_qs}",
        headers=req_headers,
    )
    assert open_res.status_code == 200
    eio_sid = json.loads(open_res.text[1:])["sid"]

    auth_payload: dict[str, str] = {}
    if token is not None:
        auth_payload["token"] = token
    if auth_view is not None:
        auth_payload["view"] = auth_view
    connect_packet = f"40{json.dumps(auth_payload)}" if auth_payload else "40"

    post_res = await http_client.post(
        f"/ws/socket.io/?EIO=4&transport=polling&sid={eio_sid}{view_qs}",
        content=connect_packet,
        headers={**req_headers, "Content-Type": "text/plain"},
    )
    assert post_res.status_code == 200

    poll_res = await http_client.get(
        f"/ws/socket.io/?EIO=4&transport=polling&sid={eio_sid}",
        headers=req_headers,
    )
    assert poll_res.status_code == 200
    idx = poll_res.text.index("40{")
    # Engine.IO polling batch separator is \x1e if multiple packets exist
    connect_body = poll_res.text[idx + 2 :].split("\x1e")[0]
    sio_sid: str = json.loads(connect_body)["sid"]

    ws_url = (
        f"ws://127.0.0.1:{port}/ws/socket.io/?EIO=4&transport=websocket&sid={eio_sid}"
    )
    ws = await websockets.connect(ws_url)
    await ws.send("2probe")
    probe_reply = await asyncio.wait_for(ws.recv(), timeout=2)
    assert probe_reply == "3probe"
    await ws.send("5")
    return eio_sid, sio_sid, ws


async def _drain_ws_events(
    ws: Any,
    expected_count: int,
    *,
    timeout: float = 1.5,
) -> list[Any]:
    events: list[Any] = []
    deadline = time.monotonic() + timeout
    while len(events) < expected_count and time.monotonic() < deadline:
        remaining = max(0.05, deadline - time.monotonic())
        try:
            raw = await asyncio.wait_for(ws.recv(), timeout=remaining)
        except TimeoutError:
            break
        if raw == "2":
            await ws.send("3")
        elif isinstance(raw, str) and raw.startswith("42"):
            events.append(json.loads(raw[2:]))
    return events


async def _assert_no_ws_events(ws: Any, *, quiet_window: float = 0.15) -> None:
    deadline = time.monotonic() + quiet_window
    while time.monotonic() < deadline:
        remaining = max(0.02, deadline - time.monotonic())
        try:
            raw = await asyncio.wait_for(ws.recv(), timeout=remaining)
        except TimeoutError:
            return
        if raw == "2":
            await ws.send("3")
        elif isinstance(raw, str) and raw.startswith("42"):
            pytest.fail(f"Expected 0 Socket.IO events, received: {raw}")


def test_view_scoped_rooms_and_caller_echo_suppression(live_server):
    base_url, port = live_server

    async def run_scenario():
        async with httpx.AsyncClient(base_url=base_url) as http_client:
            token_res = await http_client.post(
                "/auth/token",
                data={"username": "manager", "password": "manager123"},
            )
            assert token_res.status_code == 200
            access_token = token_res.json()["access_token"]
            base_headers = {"Authorization": f"Bearer {access_token}"}

            _, orders_caller_sid, ws_orders_caller = await _connect_ws_client(
                http_client, port, token=access_token, auth_view="orders"
            )
            _, _, ws_orders_peer = await _connect_ws_client(
                http_client, port, token=access_token, query_view="orders"
            )
            _, inv_caller_sid, ws_inventory = await _connect_ws_client(
                http_client, port, token=access_token, auth_view="inventory"
            )
            _, _, ws_unscoped = await _connect_ws_client(
                http_client, port, token=access_token
            )

            try:
                # 1. Inventory tab creates product with X-Socket-Id -> 0 echo to caller
                prod_res = await http_client.post(
                    "/inventory/",
                    json={"name": "Flat White", "price": 4.75, "stock": 30},
                    headers={**base_headers, "X-Socket-Id": inv_caller_sid},
                )
                assert prod_res.status_code == 201
                prod_id = prod_res.json()["id"]

                for peer_ws in (ws_orders_caller, ws_orders_peer, ws_unscoped):
                    peer_events = await _drain_ws_events(peer_ws, 1)
                    assert [e[0] for e in peer_events] == ["stock_update"]
                await _assert_no_ws_events(ws_inventory)

                # 2. Orders caller creates & cancels order -> 0 order events to
                #    inventory, 0 self-echoes to orders_caller, full ordered stream
                #    to peer & unscoped
                order_headers = {**base_headers, "X-Socket-Id": orders_caller_sid}
                create_res = await http_client.post(
                    "/orders/",
                    json={
                        "status": "pending",
                        "items": [{"product_id": prod_id, "quantity": 3}],
                    },
                    headers=order_headers,
                )
                assert create_res.status_code == 200
                order_id = create_res.json()["id"]

                cancel_res = await http_client.post(
                    f"/orders/{order_id}/cancel",
                    headers=order_headers,
                )
                assert cancel_res.status_code == 200

                peer_order_events = await _drain_ws_events(ws_orders_peer, 4)
                assert [e[0] for e in peer_order_events] == [
                    "new_order",
                    "stock_update",
                    "stock_update",
                    "order_cancelled",
                ]

                unscoped_events = await _drain_ws_events(ws_unscoped, 4)
                assert [e[0] for e in unscoped_events] == [
                    "new_order",
                    "stock_update",
                    "stock_update",
                    "order_cancelled",
                ]

                inv_events = await _drain_ws_events(ws_inventory, 2)
                assert [e[0] for e in inv_events] == ["stock_update", "stock_update"]
                await _assert_no_ws_events(ws_inventory)
                await _assert_no_ws_events(ws_orders_caller)
            finally:
                for ws in (
                    ws_orders_caller,
                    ws_orders_peer,
                    ws_inventory,
                    ws_unscoped,
                ):
                    await ws.close()

    asyncio.run(run_scenario())


_WS_SWARM_CLIENT_SCRIPT = """
import asyncio
import json
import sys
import websockets

port = int(sys.argv[1])
token = sys.argv[2]

async def connect_one(view: str):
    url = f"ws://127.0.0.1:{port}/ws/socket.io/?EIO=4&transport=websocket&view={view}"
    ws = await websockets.connect(url)
    await ws.recv()
    await ws.send("40" + json.dumps({"token": token, "view": view}))
    await ws.recv()
    return ws

async def main():
    views = ["inventory" if idx < 30 else "orders" for idx in range(100)]
    clients = await asyncio.gather(*[connect_one(v) for v in views])
    inv_stock = 0
    inv_order = 0
    ord_total = 0
    stop_flag = False

    async def reader(idx: int, ws):
        nonlocal inv_stock, inv_order, ord_total
        while not stop_flag:
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=0.1)
            except Exception:
                continue
            if raw == "2":
                await ws.send("3")
            elif isinstance(raw, str) and raw.startswith("42"):
                ev_name = json.loads(raw[2:])[0]
                if idx < 30:
                    if ev_name == "stock_update":
                        inv_stock += 1
                    else:
                        inv_order += 1
                else:
                    ord_total += 1

    tasks = [asyncio.create_task(reader(i, ws)) for i, ws in enumerate(clients)]
    sys.stdout.write("READY\\n")
    sys.stdout.flush()

    loop = asyncio.get_running_loop()
    await loop.run_in_executor(None, sys.stdin.readline)
    stop_flag = True
    await asyncio.gather(*tasks, return_exceptions=True)
    await asyncio.gather(*[ws.close() for ws in clients], return_exceptions=True)
    sys.stdout.write(
        json.dumps(
            {
                "inv_stock": inv_stock,
                "inv_order": inv_order,
                "ord_total": ord_total,
            }
        )
        + "\\n"
    )
    sys.stdout.flush()

asyncio.run(main())
"""


def test_slow_reader_and_100_clients_keep_order_write_latency_bounded(
    live_server, monkeypatch
):
    import statistics
    import subprocess

    from app import websockets as ws_mod

    base_url, port = live_server

    async def run_scenario():
        async with httpx.AsyncClient(base_url=base_url) as http_client:
            token_res = await http_client.post(
                "/auth/token",
                data={"username": "manager", "password": "manager123"},
            )
            assert token_res.status_code == 200
            access_token = token_res.json()["access_token"]
            headers = {"Authorization": f"Bearer {access_token}"}

            prod_res = await http_client.post(
                "/inventory/",
                json={"name": "House Drip", "price": 3.25, "stock": 5000},
                headers=headers,
            )
            assert prod_res.status_code == 201
            prod_id = prod_res.json()["id"]

            # Warm up route & worker threadpool before timing
            for _ in range(2):
                warm_res = await http_client.post(
                    "/orders/",
                    json={
                        "status": "pending",
                        "items": [{"product_id": prod_id, "quantity": 1}],
                    },
                    headers=headers,
                )
                assert warm_res.status_code == 200

            # Measure baseline p50 with 0 connected WebSocket clients
            zero_client_latencies_ms: list[float] = []
            for _ in range(9):
                t0 = time.perf_counter()
                r = await http_client.post(
                    "/orders/",
                    json={
                        "status": "pending",
                        "items": [{"product_id": prod_id, "quantity": 1}],
                    },
                    headers=headers,
                )
                zero_client_latencies_ms.append((time.perf_counter() - t0) * 1000.0)
                assert r.status_code == 200
                await asyncio.sleep(0.07)
            p50_zero_clients = statistics.median(zero_client_latencies_ms)

            # Connect 100 WebSocket clients (70 orders, 30 inventory) in a separate
            # client process so client-side frame parsing does not share server GIL
            swarm_proc = subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    _WS_SWARM_CLIENT_SCRIPT,
                    str(port),
                    access_token,
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                assert swarm_proc.stdout is not None
                ready_line = await asyncio.to_thread(swarm_proc.stdout.readline)
                assert ready_line.strip() == "READY"
                await asyncio.sleep(0.1)

                hundred_client_latencies_ms: list[float] = []
                for _ in range(9):
                    t0 = time.perf_counter()
                    r = await http_client.post(
                        "/orders/",
                        json={
                            "status": "pending",
                            "items": [{"product_id": prod_id, "quantity": 1}],
                        },
                        headers=headers,
                    )
                    hundred_client_latencies_ms.append(
                        (time.perf_counter() - t0) * 1000.0
                    )
                    assert r.status_code == 200
                    await asyncio.sleep(0.07)
                p50_hundred_clients = statistics.median(hundred_client_latencies_ms)
                max_swarm_delta_ms = max(5.0, p50_zero_clients * 0.5)
                assert (
                    abs(p50_hundred_clients - p50_zero_clients) <= max_swarm_delta_ms
                ), (
                    f"Expected p50 delta <= {max_swarm_delta_ms:.2f}ms between "
                    f"0 ({p50_zero_clients:.2f}ms) and 100 "
                    f"({p50_hundred_clients:.2f}ms) clients"
                )

                await asyncio.sleep(0.3)
                assert swarm_proc.stdin is not None
                swarm_proc.stdin.write("STOP\n")
                swarm_proc.stdin.flush()
                summary_line = await asyncio.to_thread(swarm_proc.stdout.readline)
                counts = json.loads(summary_line)
                assert counts == {
                    "inv_stock": 270,
                    "inv_order": 0,
                    "ord_total": 1260,
                }
            finally:
                if swarm_proc.poll() is None:
                    swarm_proc.kill()
                swarm_proc.wait(timeout=5)

            # Connect one 80 ms slow reader and one healthy orders reader
            slow_eio_sid, _, ws_slow = await _connect_ws_client(
                http_client, port, token=access_token, auth_view="orders"
            )
            _, _, ws_healthy = await _connect_ws_client(
                http_client, port, token=access_token, auth_view="orders"
            )
            orig_send = ws_mod.sio.eio.send_packet

            async def _slow_send_packet(eio_sid: str, pkt: Any) -> None:
                if eio_sid == slow_eio_sid:
                    await asyncio.sleep(0.08)
                await orig_send(eio_sid, pkt)

            monkeypatch.setattr(ws_mod.sio.eio, "send_packet", _slow_send_packet)
            try:
                create_latencies_ms: list[float] = []
                cancel_latencies_ms: list[float] = []
                created_ids: list[int] = []

                for _ in range(5):
                    t0 = time.perf_counter()
                    cr = await http_client.post(
                        "/orders/",
                        json={
                            "status": "pending",
                            "items": [{"product_id": prod_id, "quantity": 1}],
                        },
                        headers=headers,
                    )
                    create_latencies_ms.append((time.perf_counter() - t0) * 1000.0)
                    assert cr.status_code == 200
                    created_ids.append(cr.json()["id"])

                for oid in created_ids:
                    t0 = time.perf_counter()
                    cn = await http_client.post(
                        f"/orders/{oid}/cancel",
                        headers=headers,
                    )
                    cancel_latencies_ms.append((time.perf_counter() - t0) * 1000.0)
                    assert cn.status_code == 200

                max_slow_reader_p50_ms = min(60.0, p50_zero_clients + 15.0)
                assert statistics.median(create_latencies_ms) < max_slow_reader_p50_ms
                assert statistics.median(cancel_latencies_ms) < max_slow_reader_p50_ms

                # Both healthy and slow readers receive the live updates shortly after
                healthy_events = await _drain_ws_events(ws_healthy, 20, timeout=4.0)
                slow_events = await _drain_ws_events(ws_slow, 20, timeout=4.0)
                assert len(healthy_events) == 20
                assert len(slow_events) == 20
            finally:
                await ws_slow.close()
                await ws_healthy.close()

    asyncio.run(run_scenario())


def test_stalled_session_timeout_bounded_queue_and_nonblocking_logging(
    monkeypatch, capsys
):
    from app import websockets as ws_mod

    async def run_scenario():
        # 1. Connect/disconnect use standard logging and emit zero print stdout
        entered_rooms: list[tuple[str, str]] = []

        async def _fake_enter_room(sid: str, room: str, namespace: str | None = None):
            entered_rooms.append((sid, room))

        monkeypatch.setattr(ws_mod.sio, "enter_room", _fake_enter_room)
        manager_token = auth.create_access_token({"sub": "manager"})
        assert await ws_mod.connect("sid-unauth", {"QUERY_STRING": ""}) is False
        assert (
            await ws_mod.connect(
                "sid-default", {"QUERY_STRING": ""}, {"token": manager_token}
            )
            is True
        )
        assert (
            await ws_mod.connect(
                "sid-orders",
                {"QUERY_STRING": ""},
                {"token": manager_token, "view": "orders"},
            )
            is True
        )
        assert (
            await ws_mod.connect(
                "sid-inv",
                {"QUERY_STRING": "view=inventory"},
                {"token": manager_token},
            )
            is True
        )
        await ws_mod.disconnect("sid-default")

        captured = capsys.readouterr()
        assert captured.out == ""
        assert entered_rooms == [
            ("sid-default", "authenticated"),
            ("sid-default", "user:1"),
            ("sid-default", "managers"),
            ("sid-default", "orders"),
            ("sid-default", "inventory"),
            ("sid-default", "orders:user:1"),
            ("sid-default", "orders:managers"),
            ("sid-orders", "authenticated"),
            ("sid-orders", "user:1"),
            ("sid-orders", "managers"),
            ("sid-orders", "orders"),
            ("sid-orders", "orders:user:1"),
            ("sid-orders", "orders:managers"),
            ("sid-inv", "authenticated"),
            ("sid-inv", "user:1"),
            ("sid-inv", "managers"),
            ("sid-inv", "inventory"),
        ]

        # 2. Bounded queue drops oldest events when full under backpressure
        monkeypatch.setattr(ws_mod, "BROADCAST_QUEUE_MAXSIZE", 3)
        monkeypatch.setattr(ws_mod, "BROADCAST_TIMEOUT_SECONDS", 0.05)

        delivered: list[tuple[str, Any]] = []
        hold_first = asyncio.Event()

        async def _stalled_then_fast_emit(
            event: str, data: Any = None, **kwargs: Any
        ) -> None:
            if data == {"seq": 0}:
                # Simulate a stalled broadcast exceeding BROADCAST_TIMEOUT_SECONDS
                await hold_first.wait()
            delivered.append((event, data))

        monkeypatch.setattr(ws_mod.sio, "emit", _stalled_then_fast_emit)

        await ws_mod.start_broadcast_worker()
        try:
            # seq=0 stalls until 50ms timeout; seq=1..5 contend for maxsize=3 queue
            ws_mod.enqueue_broadcast("stock_update", {"seq": 0})
            await asyncio.sleep(0.01)
            for seq in range(1, 6):
                ws_mod.enqueue_broadcast("stock_update", {"seq": seq})
                assert ws_mod.get_broadcast_queue_size() <= 3

            await ws_mod.flush_broadcast_queue(timeout=1.0)
            # Stalled seq=0 timed out without blocking latest 3 items (seq=3, 4, 5)
            assert delivered == [
                ("stock_update", {"seq": 3}),
                ("stock_update", {"seq": 4}),
                ("stock_update", {"seq": 5}),
            ]
        finally:
            hold_first.set()
            await ws_mod.stop_broadcast_worker()

    asyncio.run(run_scenario())


def test_unauthenticated_and_expired_socket_handshakes_rejected(live_server):
    from datetime import timedelta

    base_url, port = live_server

    async def run_scenario():
        async with httpx.AsyncClient(base_url=base_url) as http_client:
            expired_token = auth.create_access_token(
                {"sub": "manager"},
                expires_delta=timedelta(seconds=-10),
            )
            unknown_user_token = auth.create_access_token({"sub": "ghost_user"})

            rejected_packets = [
                ("missing_token", "40"),
                ("malformed_token", f"40{json.dumps({'token': 'not-a-jwt'})}"),
                ("expired_token", f"40{json.dumps({'token': expired_token})}"),
                ("unknown_user", f"40{json.dumps({'token': unknown_user_token})}"),
            ]

            for label, connect_packet in rejected_packets:
                open_res = await http_client.get(
                    "/ws/socket.io/?EIO=4&transport=polling"
                )
                assert open_res.status_code == 200, label
                eio_sid = json.loads(open_res.text[1:])["sid"]

                post_res = await http_client.post(
                    f"/ws/socket.io/?EIO=4&transport=polling&sid={eio_sid}",
                    content=connect_packet,
                    headers={"Content-Type": "text/plain"},
                )
                assert post_res.status_code == 200, label

                poll_res = await http_client.get(
                    f"/ws/socket.io/?EIO=4&transport=polling&sid={eio_sid}"
                )
                assert poll_res.status_code == 200, label
                assert "44" in poll_res.text, f"{label}: {poll_res.text}"
                assert "40{" not in poll_res.text, f"{label}: {poll_res.text}"

            # Valid Authorization: Bearer <token> header fallback succeeds
            token_res = await http_client.post(
                "/auth/token",
                data={"username": "manager", "password": "manager123"},
            )
            assert token_res.status_code == 200
            access_token = token_res.json()["access_token"]
            _, _, ws_header = await _connect_ws_client(
                http_client,
                port,
                auth_header=f"Bearer {access_token}",
                query_view="orders",
            )
            await ws_header.close()

    asyncio.run(run_scenario())


def test_order_events_isolated_by_owner_and_manager_rooms(live_server):
    base_url, port = live_server

    db = database.SessionLocal()
    try:
        alice = models.User(
            username="staff_alice",
            hashed_password=auth.get_password_hash("alice123"),
            is_manager=False,
        )
        bob = models.User(
            username="staff_bob",
            hashed_password=auth.get_password_hash("bob123"),
            is_manager=False,
        )
        db.add_all([alice, bob])
        db.commit()
    finally:
        db.close()

    async def run_scenario():
        async with httpx.AsyncClient(base_url=base_url) as http_client:
            mgr_token = (
                await http_client.post(
                    "/auth/token",
                    data={"username": "manager", "password": "manager123"},
                )
            ).json()["access_token"]
            alice_token = (
                await http_client.post(
                    "/auth/token",
                    data={"username": "staff_alice", "password": "alice123"},
                )
            ).json()["access_token"]
            bob_token = (
                await http_client.post(
                    "/auth/token",
                    data={"username": "staff_bob", "password": "bob123"},
                )
            ).json()["access_token"]

            mgr_headers = {"Authorization": f"Bearer {mgr_token}"}
            alice_headers = {"Authorization": f"Bearer {alice_token}"}
            bob_headers = {"Authorization": f"Bearer {bob_token}"}

            prod_res = await http_client.post(
                "/inventory/",
                json={"name": "Cortado", "price": 4.25, "stock": 50},
                headers=mgr_headers,
            )
            assert prod_res.status_code == 201
            prod_id = prod_res.json()["id"]

            _, _, ws_alice_orders = await _connect_ws_client(
                http_client, port, token=alice_token, auth_view="orders"
            )
            _, _, ws_alice_inv = await _connect_ws_client(
                http_client, port, token=alice_token, auth_view="inventory"
            )
            _, _, ws_bob_orders = await _connect_ws_client(
                http_client, port, token=bob_token, auth_view="orders"
            )
            _, _, ws_mgr_orders = await _connect_ws_client(
                http_client, port, token=mgr_token, auth_view="orders"
            )
            _, _, ws_mgr_inv = await _connect_ws_client(
                http_client, port, token=mgr_token, auth_view="inventory"
            )

            try:
                # 1. Staff Bob creates and cancels his own order
                bob_create = await http_client.post(
                    "/orders/",
                    json={
                        "status": "pending",
                        "items": [{"product_id": prod_id, "quantity": 1}],
                    },
                    headers=bob_headers,
                )
                assert bob_create.status_code == 200
                bob_order_id = bob_create.json()["id"]

                bob_cancel = await http_client.post(
                    f"/orders/{bob_order_id}/cancel",
                    headers=bob_headers,
                )
                assert bob_cancel.status_code == 200

                # Bob and Manager (orders view) each get 1 new_order,
                # 2 stock_update, and 1 order_cancelled
                for target_ws in (ws_bob_orders, ws_mgr_orders):
                    evts = await _drain_ws_events(target_ws, 4)
                    assert [e[0] for e in evts] == [
                        "new_order",
                        "stock_update",
                        "stock_update",
                        "order_cancelled",
                    ]
                    await _assert_no_ws_events(target_ws)

                # Staff Alice (orders + inventory) and Manager (inventory)
                # get ONLY stock_update
                for target_ws in (ws_alice_orders, ws_alice_inv, ws_mgr_inv):
                    evts = await _drain_ws_events(target_ws, 2)
                    assert [e[0] for e in evts] == ["stock_update", "stock_update"]
                    await _assert_no_ws_events(target_ws)

                # 2. Manager creates and cancels own order -> Manager receives
                #    exactly 1 of each (no duplicate!)
                mgr_create = await http_client.post(
                    "/orders/",
                    json={
                        "status": "pending",
                        "items": [{"product_id": prod_id, "quantity": 2}],
                    },
                    headers=mgr_headers,
                )
                assert mgr_create.status_code == 200
                mgr_order_id = mgr_create.json()["id"]

                mgr_cancel = await http_client.post(
                    f"/orders/{mgr_order_id}/cancel",
                    headers=mgr_headers,
                )
                assert mgr_cancel.status_code == 200

                mgr_evts = await _drain_ws_events(ws_mgr_orders, 4)
                assert [e[0] for e in mgr_evts] == [
                    "new_order",
                    "stock_update",
                    "stock_update",
                    "order_cancelled",
                ]
                await _assert_no_ws_events(ws_mgr_orders)

                for staff_ws in (
                    ws_alice_orders,
                    ws_bob_orders,
                    ws_alice_inv,
                    ws_mgr_inv,
                ):
                    evts = await _drain_ws_events(staff_ws, 2)
                    assert [e[0] for e in evts] == ["stock_update", "stock_update"]
                    await _assert_no_ws_events(staff_ws)

                # 3. Manager cancels Staff Alice's order -> Alice & Manager
                #    receive order_cancelled; Bob does not
                alice_create = await http_client.post(
                    "/orders/",
                    json={
                        "status": "pending",
                        "items": [{"product_id": prod_id, "quantity": 1}],
                    },
                    headers=alice_headers,
                )
                assert alice_create.status_code == 200
                alice_order_id = alice_create.json()["id"]

                mgr_cancels_alice = await http_client.post(
                    f"/orders/{alice_order_id}/cancel",
                    headers=mgr_headers,
                )
                assert mgr_cancels_alice.status_code == 200

                for target_ws in (ws_alice_orders, ws_mgr_orders):
                    evts = await _drain_ws_events(target_ws, 4)
                    assert [e[0] for e in evts] == [
                        "new_order",
                        "stock_update",
                        "stock_update",
                        "order_cancelled",
                    ]
                    await _assert_no_ws_events(target_ws)

                for other_ws in (ws_bob_orders, ws_alice_inv, ws_mgr_inv):
                    evts = await _drain_ws_events(other_ws, 2)
                    assert [e[0] for e in evts] == ["stock_update", "stock_update"]
                    await _assert_no_ws_events(other_ws)

                # 4. Ownerless order (user_id=None) cancelled by Manager ->
                #    ONLY Manager receives order_cancelled
                db_inner = database.SessionLocal()
                try:
                    ownerless = models.Order(user_id=None, status="pending")
                    db_inner.add(ownerless)
                    db_inner.flush()
                    db_inner.add(
                        models.OrderItem(
                            order_id=ownerless.id,
                            product_id=prod_id,
                            quantity=1,
                        )
                    )
                    db_inner.commit()
                    ownerless_id = ownerless.id
                finally:
                    db_inner.close()

                ownerless_cancel = await http_client.post(
                    f"/orders/{ownerless_id}/cancel",
                    headers=mgr_headers,
                )
                assert ownerless_cancel.status_code == 200

                mgr_ownerless_evts = await _drain_ws_events(ws_mgr_orders, 2)
                assert [e[0] for e in mgr_ownerless_evts] == [
                    "stock_update",
                    "order_cancelled",
                ]
                await _assert_no_ws_events(ws_mgr_orders)

                for non_mgr_ws in (
                    ws_alice_orders,
                    ws_bob_orders,
                    ws_alice_inv,
                    ws_mgr_inv,
                ):
                    evts = await _drain_ws_events(non_mgr_ws, 1)
                    assert [e[0] for e in evts] == ["stock_update"]
                    await _assert_no_ws_events(non_mgr_ws)
            finally:
                for ws in (
                    ws_alice_orders,
                    ws_alice_inv,
                    ws_bob_orders,
                    ws_mgr_orders,
                    ws_mgr_inv,
                ):
                    await ws.close()

    asyncio.run(run_scenario())


def test_per_session_queues_isolate_stalled_client_and_cancel_leaked_tasks(
    monkeypatch,
):
    from app import websockets as ws_mod

    async def run_scenario():
        manager = ws_mod.sio.manager
        assert isinstance(manager, ws_mod.BoundedAsyncManager)

        monkeypatch.setattr(ws_mod, "BROADCAST_TIMEOUT_SECONDS", 0.08)

        # Register 3 sessions: 1 stalled orders client, 1 healthy orders client,
        # and 1 healthy inventory client using real BoundedAsyncManager rooms.
        sessions = [
            ("sid-stalled-ord", "eio-stalled-ord", ws_mod.ORDERS_ROOM),
            ("sid-healthy-ord", "eio-healthy-ord", ws_mod.ORDERS_ROOM),
            ("sid-healthy-inv", "eio-healthy-inv", ws_mod.INVENTORY_ROOM),
        ]
        for sid, eio_sid, room in sessions:
            await manager.enter_room(sid, "/", None, eio_sid=eio_sid)
            await manager.enter_room(sid, "/", room, eio_sid=eio_sid)

        healthy_deliveries: dict[str, list[tuple[str, float]]] = {
            "eio-healthy-ord": [],
            "eio-healthy-inv": [],
        }
        stalled_started = 0
        stalled_cancelled = 0
        stalled_tasks: list[asyncio.Task[Any]] = []
        stall_gate = asyncio.Event()

        async def _fake_send_eio_packet(eio_sid: str, pkt: Any) -> None:
            nonlocal stalled_started, stalled_cancelled
            if eio_sid == "eio-stalled-ord":
                stalled_started += 1
                current = asyncio.current_task()
                if current is not None:
                    stalled_tasks.append(current)
                try:
                    await stall_gate.wait()
                except asyncio.CancelledError:
                    stalled_cancelled += 1
                    raise
                return
            decoded = str(pkt.data)
            healthy_deliveries[eio_sid].append((decoded, time.perf_counter()))

        monkeypatch.setattr(ws_mod.sio, "_send_eio_packet", _fake_send_eio_packet)

        await ws_mod.start_broadcast_worker()
        try:
            enqueued_at: dict[int, float] = {}
            t_start = time.perf_counter()
            for seq in range(4):
                enqueued_at[seq] = time.perf_counter()
                ws_mod.enqueue_broadcast(
                    "new_order",
                    {"seq": seq},
                    room=ws_mod.ORDERS_ROOM,
                )
                ws_mod.enqueue_broadcast(
                    "stock_update",
                    {"seq": seq},
                    room=ws_mod.INVENTORY_ROOM,
                )

            await ws_mod.flush_broadcast_queue(timeout=1.0)
            drain_ms = (time.perf_counter() - t_start) * 1000.0
            assert drain_ms < 50.0, f"Worker drain took {drain_ms:.2f}ms"

            # Healthy clients in both rooms received all 4 ordered events in < 20 ms
            ord_deliveries = healthy_deliveries["eio-healthy-ord"]
            inv_deliveries = healthy_deliveries["eio-healthy-inv"]
            delivery_deadline = time.monotonic() + 0.05
            while (
                len(ord_deliveries) < 4 or len(inv_deliveries) < 4
            ) and time.monotonic() < delivery_deadline:
                await asyncio.sleep(0.001)
            assert len(ord_deliveries) == 4
            assert len(inv_deliveries) == 4
            for seq in range(4):
                assert f'"seq": {seq}' in ord_deliveries[seq][0] or (
                    f'"seq":{seq}' in ord_deliveries[seq][0]
                )
                assert f'"seq": {seq}' in inv_deliveries[seq][0] or (
                    f'"seq":{seq}' in inv_deliveries[seq][0]
                )
                ord_lat_ms = (ord_deliveries[seq][1] - enqueued_at[seq]) * 1000.0
                inv_lat_ms = (inv_deliveries[seq][1] - enqueued_at[seq]) * 1000.0
                assert ord_lat_ms < 20.0, f"Healthy orders latency {ord_lat_ms:.2f}ms"
                assert inv_lat_ms < 20.0, (
                    f"Healthy inventory latency {inv_lat_ms:.2f}ms"
                )

            # Wait for the stalled client's per-session timeouts to fire and verify
            # every timed-out send task was cancelled cleanly with zero leaks.
            deadline = time.monotonic() + 1.0
            while stalled_cancelled < 4 and time.monotonic() < deadline:
                await asyncio.sleep(0.02)

            assert stalled_started == 4
            assert stalled_cancelled == 4
            assert len(set(stalled_tasks)) == 1
            stalled_sender_task = stalled_tasks[0]

            # Disconnecting sessions cancels sender tasks and frees per-session state.
            assert manager.has_session("eio-stalled-ord") is True
            assert manager.has_session("eio-healthy-ord") is True
            assert manager.has_session("eio-healthy-inv") is True
            for sid, eio_sid, _ in sessions:
                await manager.disconnect(sid, "/")
                assert manager.has_session(eio_sid) is False
            assert stalled_sender_task.done() and stalled_sender_task.cancelled()
            assert manager.get_active_session_count() == 0
        finally:
            stall_gate.set()
            for sid, _, _ in sessions:
                await manager.disconnect(sid, "/")
            await ws_mod.stop_broadcast_worker()

    asyncio.run(run_scenario())


def test_per_session_queue_overflow_rapid_disconnect_and_shutdown(monkeypatch):
    from app import websockets as ws_mod

    async def run_scenario():
        manager = ws_mod.sio.manager
        assert isinstance(manager, ws_mod.BoundedAsyncManager)

        monkeypatch.setattr(ws_mod, "SESSION_QUEUE_MAXSIZE", 2)
        monkeypatch.setattr(ws_mod, "BROADCAST_TIMEOUT_SECONDS", 0.5)

        await manager.enter_room("sid-slow", "/", None, eio_sid="eio-slow")
        await manager.enter_room(
            "sid-slow", "/", ws_mod.ORDERS_ROOM, eio_sid="eio-slow"
        )
        await manager.enter_room("sid-drop", "/", None, eio_sid="eio-drop")
        await manager.enter_room(
            "sid-drop", "/", ws_mod.ORDERS_ROOM, eio_sid="eio-drop"
        )

        slow_gate = asyncio.Event()
        slow_first_started = asyncio.Event()
        slow_received: list[str] = []
        drop_cancelled = False

        async def _fake_send_eio_packet(eio_sid: str, pkt: Any) -> None:
            nonlocal drop_cancelled
            if eio_sid == "eio-slow":
                if not slow_first_started.is_set():
                    slow_first_started.set()
                    await slow_gate.wait()
                slow_received.append(str(pkt.data))
                return
            if eio_sid == "eio-drop":
                # Simulate rapid disconnect raising KeyError on first event,
                # or stalling until cancelled.
                if '"seq": 0' in str(pkt.data) or '"seq":0' in str(pkt.data):
                    raise KeyError("eio-drop")
                try:
                    await asyncio.Event().wait()
                except asyncio.CancelledError:
                    drop_cancelled = True
                    raise

        monkeypatch.setattr(ws_mod.sio, "_send_eio_packet", _fake_send_eio_packet)

        await ws_mod.start_broadcast_worker()
        try:
            # First event blocks eio-slow and triggers KeyError on eio-drop (no crash)
            ws_mod.enqueue_broadcast("new_order", {"seq": 0}, room=ws_mod.ORDERS_ROOM)
            await asyncio.wait_for(slow_first_started.wait(), timeout=1.0)

            # Enqueue 4 more events while eio-slow is blocked;
            # maxsize=2 retains latest 2
            for seq in range(1, 5):
                ws_mod.enqueue_broadcast(
                    "new_order", {"seq": seq}, room=ws_mod.ORDERS_ROOM
                )
            await ws_mod.flush_broadcast_queue(timeout=1.0)

            # Disconnect eio-drop while its second send is in-flight -> cancels cleanly
            await manager.disconnect("sid-drop", "/")
            assert manager.has_session("eio-drop") is False
            assert drop_cancelled is True

            # Unblock eio-slow: receives seq=0 (in-flight) plus latest 2 queued (3, 4)
            slow_gate.set()
            deadline = time.monotonic() + 1.0
            while len(slow_received) < 3 and time.monotonic() < deadline:
                await asyncio.sleep(0.01)

            assert len(slow_received) == 3
            assert '"seq":0' in slow_received[0] or '"seq": 0' in slow_received[0]
            assert '"seq":3' in slow_received[1] or '"seq": 3' in slow_received[1]
            assert '"seq":4' in slow_received[2] or '"seq": 4' in slow_received[2]

            # stop_broadcast_worker shuts down remaining session sender tasks
            assert manager.get_active_session_count() == 1
            await ws_mod.stop_broadcast_worker()
            assert manager.get_active_session_count() == 0
        finally:
            slow_gate.set()
            await manager.disconnect("sid-slow", "/")
            await manager.disconnect("sid-drop", "/")
            await ws_mod.stop_broadcast_worker()

    asyncio.run(run_scenario())
