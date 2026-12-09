import asyncio
import contextlib
import logging
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qs
from weakref import WeakKeyDictionary

from engineio import packet as eio_packet
from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from socketio import AsyncManager, AsyncServer
from socketio import packet as sio_packet
from socketio.asgi import ASGIApp

from app import auth as auth_mod

logger = logging.getLogger(__name__)

ORDERS_ROOM = "orders"
INVENTORY_ROOM = "inventory"
AUTHENTICATED_ROOM = "authenticated"
MANAGERS_ROOM = "managers"
ORDERS_MANAGERS_ROOM = "orders:managers"
STOCK_ROOMS: list[str] = [AUTHENTICATED_ROOM]
SOCKET_ID_HEADER = "X-Socket-Id"


def get_user_room(user_id: int) -> str:
    return f"user:{user_id}"


def get_order_user_room(user_id: int) -> str:
    return f"orders:user:{user_id}"


def get_order_event_rooms(owner_user_id: int | None) -> list[str]:
    if owner_user_id is None:
        return [ORDERS_MANAGERS_ROOM]
    return [get_order_user_room(owner_user_id), ORDERS_MANAGERS_ROOM]


BROADCAST_QUEUE_MAXSIZE = 1024
BROADCAST_TIMEOUT_SECONDS = 0.5
BROADCAST_BATCH_SIZE = 8


class BoundedAsyncManager(AsyncManager):  # type: ignore[misc]
    async def emit(
        self,
        event: str,
        data: Any,
        namespace: str,
        room: Any = None,
        skip_sid: Any = None,
        callback: Any = None,
        to: Any = None,
        **kwargs: Any,
    ) -> None:
        if callback is not None:
            await super().emit(
                event,
                data,
                namespace,
                room=room,
                skip_sid=skip_sid,
                callback=callback,
                to=to,
                **kwargs,
            )
            return

        target_room = to or room
        if namespace not in self.rooms:
            return

        skip_sids = skip_sid if isinstance(skip_sid, list) else [skip_sid]
        participants = [
            eio_sid
            for sid, eio_sid in self.get_participants(namespace, target_room)
            if sid not in skip_sids
        ]
        if not participants:
            return

        # Yield so any in-flight HTTP response flushes before packet fan-out starts.
        await asyncio.sleep(0)
        await asyncio.sleep(0)

        if isinstance(data, tuple):
            payload = list(data)
        elif data is not None:
            payload = [data]
        else:
            payload = []

        pkt = self.server.packet_class(
            sio_packet.EVENT,
            namespace=namespace,
            data=[event, *payload],
        )
        encoded_packets = pkt.encode()
        if not isinstance(encoded_packets, list):
            encoded_packets = [encoded_packets]
        eio_packets = [
            eio_packet.Packet(eio_packet.MESSAGE, encoded)
            for encoded in encoded_packets
        ]

        tasks: list[asyncio.Task[Any]] = []
        total = len(participants)
        for idx, eio_sid in enumerate(participants):
            for raw_pkt in eio_packets:
                tasks.append(
                    asyncio.create_task(self.server._send_eio_packet(eio_sid, raw_pkt))
                )
            if (idx + 1) < total and (idx + 1) % BROADCAST_BATCH_SIZE == 0:
                await asyncio.sleep(0)

        if not tasks:
            return

        done, pending = await asyncio.wait(tasks, timeout=BROADCAST_TIMEOUT_SECONDS)
        if pending:
            for stalled_task in pending:
                stalled_task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            logger.warning(
                "Timed out delivering '%s' to %d stalled session(s) after %.2fs",
                event,
                len(pending),
                BROADCAST_TIMEOUT_SECONDS,
            )
        for completed_task in done:
            if not completed_task.cancelled():
                exc = completed_task.exception()
                if exc is not None:
                    logger.warning(
                        "Failed delivering Socket.IO event '%s': %s",
                        event,
                        exc,
                    )


sio = AsyncServer(
    async_mode="asgi",
    cors_allowed_origins=[],
    client_manager=BoundedAsyncManager(),
)
socket_app = ASGIApp(sio, socketio_path="/ws/socket.io")


@dataclass(slots=True)
class _BroadcastItem:
    event: str
    data: Any
    room: str | list[str] | None = None
    skip_sid: str | None = None


@dataclass
class _LoopBroadcastState:
    queue: asyncio.Queue[_BroadcastItem]
    worker_task: asyncio.Task[None] | None = None


_loop_states: WeakKeyDictionary[asyncio.AbstractEventLoop, _LoopBroadcastState] = (
    WeakKeyDictionary()
)


def _get_or_create_loop_state(
    loop: asyncio.AbstractEventLoop,
) -> _LoopBroadcastState:
    state = _loop_states.get(loop)
    if state is None:
        state = _LoopBroadcastState(
            queue=asyncio.Queue(maxsize=BROADCAST_QUEUE_MAXSIZE)
        )
        _loop_states[loop] = state
    return state


async def _broadcast_worker(queue: asyncio.Queue[_BroadcastItem]) -> None:
    current_task = asyncio.current_task()
    while True:
        if current_task is not None and current_task.cancelling() > 0:
            raise asyncio.CancelledError
        item = await queue.get()
        try:
            if current_task is not None and current_task.cancelling() > 0:
                raise asyncio.CancelledError
            async with asyncio.timeout(BROADCAST_TIMEOUT_SECONDS):
                await sio.emit(
                    item.event,
                    item.data,
                    room=item.room,
                    skip_sid=item.skip_sid,
                )
        except TimeoutError:
            logger.warning(
                "Timed out broadcasting event '%s' after %.2fs",
                item.event,
                BROADCAST_TIMEOUT_SECONDS,
            )
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Unexpected error broadcasting event '%s'", item.event)
        finally:
            queue.task_done()


def _ensure_worker_started(
    loop: asyncio.AbstractEventLoop,
    state: _LoopBroadcastState,
) -> None:
    if state.worker_task is None or state.worker_task.done():
        state.worker_task = loop.create_task(
            _broadcast_worker(state.queue),
            name="socketio-broadcast-worker",
        )


async def start_broadcast_worker() -> None:
    loop = asyncio.get_running_loop()
    state = _get_or_create_loop_state(loop)
    _ensure_worker_started(loop, state)


async def stop_broadcast_worker() -> None:
    loop = asyncio.get_running_loop()
    state = _loop_states.pop(loop, None)
    if state is None:
        return
    if state.worker_task is not None and not state.worker_task.done():
        state.worker_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await state.worker_task


async def flush_broadcast_queue(timeout: float | None = 2.0) -> None:
    loop = asyncio.get_running_loop()
    state = _loop_states.get(loop)
    if state is None:
        return
    if timeout is None:
        await state.queue.join()
    else:
        await asyncio.wait_for(state.queue.join(), timeout=timeout)


def get_broadcast_queue_size() -> int:
    loop = asyncio.get_running_loop()
    state = _loop_states.get(loop)
    return 0 if state is None else state.queue.qsize()


def get_request_socket_id(request: Request) -> str | None:
    raw_sid = request.headers.get(SOCKET_ID_HEADER)
    if raw_sid is None:
        return None
    sid = raw_sid.strip()
    return sid or None


def enqueue_broadcast(
    event: str,
    data: Any,
    *,
    room: str | list[str] | None = None,
    skip_sid: str | None = None,
) -> None:
    loop = asyncio.get_running_loop()
    state = _get_or_create_loop_state(loop)
    item = _BroadcastItem(event=event, data=data, room=room, skip_sid=skip_sid)
    try:
        state.queue.put_nowait(item)
    except asyncio.QueueFull:
        with contextlib.suppress(asyncio.QueueEmpty):
            state.queue.get_nowait()
            state.queue.task_done()
        with contextlib.suppress(asyncio.QueueFull):
            state.queue.put_nowait(item)
        logger.warning(
            "Broadcast queue reached capacity (%d); dropped oldest queued event",
            state.queue.maxsize,
        )
    _ensure_worker_started(loop, state)


_fastapi_app: FastAPI | None = None


def init_websockets(app: FastAPI) -> None:
    global _fastapi_app
    _fastapi_app = app
    app.mount("/ws", socket_app)


def _extract_auth_token(
    environ: dict[str, Any],
    auth: Any = None,
) -> str | None:
    if isinstance(auth, dict):
        raw_token = auth.get("token")
        if isinstance(raw_token, str) and raw_token.strip():
            return raw_token.strip()

    auth_header = environ.get("HTTP_AUTHORIZATION")
    if isinstance(auth_header, bytes):
        auth_header = auth_header.decode("latin-1", errors="ignore")
    if isinstance(auth_header, str) and auth_header.strip():
        return auth_header.strip()
    return None


def _extract_requested_view(
    environ: dict[str, Any],
    auth: Any = None,
) -> str | None:
    if isinstance(auth, dict):
        auth_view = auth.get("view")
        if isinstance(auth_view, str):
            normalized = auth_view.strip().lower()
            if normalized in (ORDERS_ROOM, INVENTORY_ROOM):
                return normalized

    query_string = environ.get("QUERY_STRING", "")
    if isinstance(query_string, bytes):
        query_string = query_string.decode("latin-1", errors="ignore")
    if isinstance(query_string, str) and query_string:
        values = parse_qs(query_string).get("view")
        if values:
            normalized = values[0].strip().lower()
            if normalized in (ORDERS_ROOM, INVENTORY_ROOM):
                return normalized
    return None


async def connect(
    sid: str,
    environ: dict[str, Any],
    auth: Any = None,
) -> bool:
    token = _extract_auth_token(environ, auth)
    if not token:
        logger.debug("Rejected unauthenticated Socket.IO connection: %s", sid)
        return False

    asgi_scope = environ.get("asgi.scope")
    request_app = (
        asgi_scope.get("app") if isinstance(asgi_scope, dict) else None
    ) or _fastapi_app

    user = await run_in_threadpool(
        auth_mod.get_user_from_token,
        token,
        app=request_app,
    )
    if user is None:
        logger.debug("Rejected Socket.IO connection with invalid token: %s", sid)
        return False

    is_manager = bool(user.is_manager)
    view = _extract_requested_view(environ, auth)
    rooms_to_join: list[str] = [AUTHENTICATED_ROOM, get_user_room(user.id)]
    if is_manager:
        rooms_to_join.append(MANAGERS_ROOM)

    if view == ORDERS_ROOM:
        rooms_to_join.append(ORDERS_ROOM)
        rooms_to_join.append(get_order_user_room(user.id))
        if is_manager:
            rooms_to_join.append(ORDERS_MANAGERS_ROOM)
    elif view == INVENTORY_ROOM:
        rooms_to_join.append(INVENTORY_ROOM)
    else:
        rooms_to_join.append(ORDERS_ROOM)
        rooms_to_join.append(INVENTORY_ROOM)
        rooms_to_join.append(get_order_user_room(user.id))
        if is_manager:
            rooms_to_join.append(ORDERS_MANAGERS_ROOM)

    for room_name in rooms_to_join:
        await sio.enter_room(sid, room_name)
    logger.debug(
        "Client connected: %s (user_id=%s, is_manager=%s, rooms=%s)",
        sid,
        user.id,
        is_manager,
        tuple(rooms_to_join),
    )
    return True


async def disconnect(sid: str) -> None:
    logger.debug("Client disconnected: %s", sid)


sio.on("connect", connect)
sio.on("disconnect", disconnect)
