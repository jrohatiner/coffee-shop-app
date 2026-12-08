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
SESSION_QUEUE_MAXSIZE = 256


@dataclass(slots=True)
class _SessionPacketBatch:
    event: str
    packets: tuple[Any, ...]


@dataclass
class _SessionSendState:
    queue: asyncio.Queue[_SessionPacketBatch]
    sender_task: asyncio.Task[None] | None = None


class BoundedAsyncManager(AsyncManager):  # type: ignore[misc]
    def __init__(self) -> None:
        super().__init__()
        self._loop_sessions: WeakKeyDictionary[
            asyncio.AbstractEventLoop, dict[str, _SessionSendState]
        ] = WeakKeyDictionary()

    def _get_or_create_loop_sessions(
        self,
        loop: asyncio.AbstractEventLoop,
    ) -> dict[str, _SessionSendState]:
        sessions = self._loop_sessions.get(loop)
        if sessions is None:
            sessions = {}
            self._loop_sessions[loop] = sessions
        return sessions

    def _is_eio_sid_connected(self, eio_sid: str) -> bool:
        for ns_rooms in self.rooms.values():
            all_sids = ns_rooms.get(None)
            if all_sids and eio_sid in all_sids.values():
                return True
        return False

    def get_active_session_count(self) -> int:
        loop = asyncio.get_running_loop()
        sessions = self._loop_sessions.get(loop)
        return 0 if sessions is None else len(sessions)

    def has_session(self, eio_sid: str) -> bool:
        loop = asyncio.get_running_loop()
        sessions = self._loop_sessions.get(loop)
        return False if sessions is None else eio_sid in sessions

    async def _session_sender(
        self,
        eio_sid: str,
        queue: asyncio.Queue[_SessionPacketBatch],
    ) -> None:
        while True:
            batch = await queue.get()
            try:
                for raw_pkt in batch.packets:
                    send_task: asyncio.Task[Any] = asyncio.create_task(
                        self.server._send_eio_packet(eio_sid, raw_pkt)
                    )
                    try:
                        _, pending = await asyncio.wait(
                            {send_task},
                            timeout=BROADCAST_TIMEOUT_SECONDS,
                        )
                        if pending:
                            send_task.cancel()
                            with contextlib.suppress(asyncio.CancelledError, Exception):
                                await send_task
                            logger.warning(
                                "Timed out delivering '%s' to stalled session '%s' "
                                "after %.2fs",
                                batch.event,
                                eio_sid,
                                BROADCAST_TIMEOUT_SECONDS,
                            )
                            break
                        if not send_task.cancelled():
                            exc = send_task.exception()
                            if exc is not None:
                                if isinstance(exc, KeyError):
                                    logger.debug(
                                        "Session '%s' disconnected during delivery "
                                        "of '%s'",
                                        eio_sid,
                                        batch.event,
                                    )
                                    break
                                logger.warning(
                                    "Failed delivering Socket.IO event '%s' to "
                                    "session '%s': %s",
                                    batch.event,
                                    eio_sid,
                                    exc,
                                )
                    finally:
                        if not send_task.done():
                            send_task.cancel()
                            with contextlib.suppress(asyncio.CancelledError, Exception):
                                await send_task
            finally:
                queue.task_done()

    def _enqueue_for_session(
        self,
        loop: asyncio.AbstractEventLoop,
        eio_sid: str,
        batch: _SessionPacketBatch,
    ) -> None:
        sessions = self._get_or_create_loop_sessions(loop)
        session_state = sessions.get(eio_sid)
        if session_state is None:
            session_state = _SessionSendState(
                queue=asyncio.Queue(maxsize=SESSION_QUEUE_MAXSIZE)
            )
            sessions[eio_sid] = session_state

        try:
            session_state.queue.put_nowait(batch)
        except asyncio.QueueFull:
            with contextlib.suppress(asyncio.QueueEmpty):
                session_state.queue.get_nowait()
                session_state.queue.task_done()
            with contextlib.suppress(asyncio.QueueFull):
                session_state.queue.put_nowait(batch)
            logger.warning(
                "Session queue for '%s' reached capacity (%d); "
                "dropped oldest queued event",
                eio_sid,
                session_state.queue.maxsize,
            )

        if session_state.sender_task is None or session_state.sender_task.done():
            session_state.sender_task = loop.create_task(
                self._session_sender(eio_sid, session_state.queue),
                name=f"socketio-session-sender-{eio_sid}",
            )

    async def _close_session(self, eio_sid: str) -> None:
        loop = asyncio.get_running_loop()
        sessions = self._loop_sessions.get(loop)
        if not sessions:
            return
        session_state = sessions.pop(eio_sid, None)
        if session_state is None:
            return
        task = session_state.sender_task
        if task is not None and not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    async def disconnect(
        self,
        sid: str,
        namespace: str,
        **kwargs: Any,
    ) -> Any:
        eio_sid = self.eio_sid_from_sid(sid, namespace)
        result = await super().disconnect(sid, namespace, **kwargs)
        if eio_sid is not None and not self._is_eio_sid_connected(eio_sid):
            await self._close_session(eio_sid)
        return result

    async def shutdown(self) -> None:
        loop = asyncio.get_running_loop()
        sessions = self._loop_sessions.pop(loop, None)
        if not sessions:
            return
        tasks: list[asyncio.Task[None]] = []
        for session_state in sessions.values():
            task = session_state.sender_task
            if task is not None and not task.done():
                task.cancel()
                tasks.append(task)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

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

        # Yield so any in-flight HTTP response flushes before packet fan-out starts.
        await asyncio.sleep(0)
        await asyncio.sleep(0)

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
        eio_packets = tuple(
            eio_packet.Packet(eio_packet.MESSAGE, encoded)
            for encoded in encoded_packets
        )
        if not eio_packets:
            return

        batch = _SessionPacketBatch(event=event, packets=eio_packets)
        loop = asyncio.get_running_loop()
        total = len(participants)
        for idx, eio_sid in enumerate(participants):
            if not self._is_eio_sid_connected(eio_sid):
                continue
            self._enqueue_for_session(loop, eio_sid, batch)
            if (idx + 1) < total and (idx + 1) % BROADCAST_BATCH_SIZE == 0:
                await asyncio.sleep(0)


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
            outer_timeout = BROADCAST_TIMEOUT_SECONDS * 1.25
            await asyncio.wait_for(
                sio.emit(
                    item.event,
                    item.data,
                    room=item.room,
                    skip_sid=item.skip_sid,
                ),
                timeout=outer_timeout,
            )
        except TimeoutError:
            logger.warning(
                "Timed out broadcasting event '%s' after %.2fs",
                item.event,
                outer_timeout,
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
    if (
        state is not None
        and state.worker_task is not None
        and not state.worker_task.done()
    ):
        state.worker_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await state.worker_task
    if isinstance(sio.manager, BoundedAsyncManager):
        await sio.manager.shutdown()


async def flush_broadcast_queue(timeout: float | None = 2.0) -> None:
    loop = asyncio.get_running_loop()
    state = _loop_states.get(loop)
    if state is None:
        return
    if timeout is None:
        await state.queue.join()
    else:
        await asyncio.wait_for(state.queue.join(), timeout=timeout)
    # Yield briefly so healthy per-session sender tasks drain without waiting
    # on stalled clients.
    for _ in range(3):
        await asyncio.sleep(0)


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

    user = await run_in_threadpool(
        auth_mod.get_user_from_token,
        token,
        app=_fastapi_app,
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
