import asyncio
import json
import os
import socket
import sys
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
from sqlalchemy.pool import StaticPool  # noqa: E402

from tests.conftest import (  # noqa: E402
    build_test_engine,
    get_configured_database_url,
    reset_test_database,
)

if get_configured_database_url() is None:
    os.environ.setdefault("DATABASE_URL", "sqlite://")
os.environ.setdefault("JWT_SECRET", "test_jwt_secret")

from app import auth, database, models  # noqa: E402
from app.main import app  # noqa: E402

test_engine = build_test_engine(
    "sqlite://",
    poolclass=StaticPool,
)
_MANAGER_HASH = auth.get_password_hash("manager123")


@pytest.fixture(scope="session", autouse=True)
def _dispose_ws_test_engine():
    yield
    test_engine.dispose()


@pytest.fixture(autouse=True)
def reset_db(monkeypatch):
    monkeypatch.setattr(database, "engine", test_engine)
    database.SessionLocal.configure(bind=test_engine)
    reset_test_database(test_engine)
    db = database.SessionLocal()
    try:
        user = models.User(
            username="manager",
            hashed_password=_MANAGER_HASH,
            is_manager=True,
        )
        db.add(user)
        db.commit()
    finally:
        db.close()
    yield
    test_engine.dispose()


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
            # 1. Engine.IO polling handshake -> 200 OK open packet
            open_res = await http_client.get("/ws/socket.io/?EIO=4&transport=polling")
            assert open_res.status_code == 200
            assert open_res.text.startswith("0{")
            sid = json.loads(open_res.text[1:])["sid"]

            # 2. Connect to Socket.IO default '/' namespace over polling
            post_res = await http_client.post(
                f"/ws/socket.io/?EIO=4&transport=polling&sid={sid}",
                content="40",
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

                # Authenticate REST client and trigger mutations
                token_res = await http_client.post(
                    "/auth/token",
                    data={"username": "manager", "password": "manager123"},
                )
                assert token_res.status_code == 200
                headers = {
                    "Authorization": f"Bearer {token_res.json()['access_token']}"
                }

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
                    "order_id": order_id,
                }

    asyncio.run(run_scenario())


async def _connect_ws_client(
    http_client: httpx.AsyncClient,
    port: int,
    *,
    query_view: str | None = None,
    auth_view: str | None = None,
) -> tuple[str, str, Any]:
    view_qs = f"&view={query_view}" if query_view else ""
    open_res = await http_client.get(f"/ws/socket.io/?EIO=4&transport=polling{view_qs}")
    assert open_res.status_code == 200
    eio_sid = json.loads(open_res.text[1:])["sid"]

    connect_packet = (
        f"40{json.dumps({'view': auth_view})}" if auth_view is not None else "40"
    )
    post_res = await http_client.post(
        f"/ws/socket.io/?EIO=4&transport=polling&sid={eio_sid}{view_qs}",
        content=connect_packet,
        headers={"Content-Type": "text/plain"},
    )
    assert post_res.status_code == 200

    poll_res = await http_client.get(
        f"/ws/socket.io/?EIO=4&transport=polling&sid={eio_sid}"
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
            base_headers = {
                "Authorization": f"Bearer {token_res.json()['access_token']}"
            }

            _, orders_caller_sid, ws_orders_caller = await _connect_ws_client(
                http_client, port, auth_view="orders"
            )
            _, _, ws_orders_peer = await _connect_ws_client(
                http_client, port, query_view="orders"
            )
            _, inv_caller_sid, ws_inventory = await _connect_ws_client(
                http_client, port, auth_view="inventory"
            )
            _, _, ws_unscoped = await _connect_ws_client(http_client, port)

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

async def connect_one(view: str):
    url = f"ws://127.0.0.1:{port}/ws/socket.io/?EIO=4&transport=websocket&view={view}"
    ws = await websockets.connect(url)
    await ws.recv()
    await ws.send("40" + json.dumps({"view": view}))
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
            headers = {"Authorization": f"Bearer {token_res.json()['access_token']}"}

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
                [sys.executable, "-c", _WS_SWARM_CLIENT_SCRIPT, str(port)],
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
                max_swarm_delta_ms = (
                    3.0
                    if test_engine.dialect.name == "sqlite"
                    else max(3.0, p50_zero_clients * 0.5)
                )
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
                http_client, port, auth_view="orders"
            )
            _, _, ws_healthy = await _connect_ws_client(
                http_client, port, auth_view="orders"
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

                max_slow_reader_p50_ms = (
                    15.0
                    if test_engine.dialect.name == "sqlite"
                    else min(60.0, p50_zero_clients + 15.0)
                )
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
        await ws_mod.connect("sid-default", {"QUERY_STRING": ""})
        await ws_mod.connect("sid-orders", {"QUERY_STRING": ""}, {"view": "orders"})
        await ws_mod.connect("sid-inv", {"QUERY_STRING": "view=inventory"}, None)
        await ws_mod.disconnect("sid-default")

        captured = capsys.readouterr()
        assert captured.out == ""
        assert entered_rooms == [
            ("sid-default", "orders"),
            ("sid-default", "inventory"),
            ("sid-orders", "orders"),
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
