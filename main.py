"""SyncSpeaker: play one YouTube video in sync across phones on the same Wi-Fi.

Run with `python main.py` (add `--https` so phones can keep their screens awake).
"""

from __future__ import annotations

import argparse
import asyncio
import io
import logging
import re
import socket
import time
from pathlib import Path

import segno
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from sinc import protocol as p
from sinc.room import Client, Room, RoomError, RoomRegistry, now_ms
from sinc.synclog import SyncLog
from sinc.youtube import VideoUnavailable, extract_youtube_id, lookup_video

log = logging.getLogger("syncspeaker")

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
INDEX_HTML = STATIC_DIR / "index.html"

SEND_TIMEOUT_S = 2.0
DEVICES_INTERVAL_MS = 1000.0
NO_CACHE = {"Cache-Control": "no-cache"}

app = FastAPI(title="SyncSpeaker")
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
registry = RoomRegistry()
sync_log: SyncLog | None = None  # set by --log


@app.middleware("http")
async def revalidate_static(request: Request, call_next):
    # Phones otherwise keep running an old copy of the app's JavaScript after an update.
    response = await call_next(request)
    if request.url.path.startswith("/static/"):
        response.headers.setdefault("Cache-Control", "no-cache")
    return response


# ---------- pages ----------

@app.get("/")
async def index():
    return FileResponse(INDEX_HTML, headers=NO_CACHE)


@app.get("/r/{room_code}")
async def room_page(room_code: str):
    return FileResponse(INDEX_HTML, headers=NO_CACHE)


def get_local_ip() -> str:
    """This computer's address on the local network (no packets are sent)."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"


def join_url(request: Request, code: str) -> str:
    """Link other phones can open. If this page was opened as localhost, use
    the computer's network address instead, which phones can reach."""
    host = request.url.hostname or "localhost"
    if host in ("localhost", "127.0.0.1", "::1"):
        host = get_local_ip()
    if ":" in host:
        host = f"[{host}]"
    port = request.url.port
    netloc = host if port is None else f"{host}:{port}"
    return f"{request.url.scheme}://{netloc}/r/{code}"


def _room_code_or_404(room_code: str) -> str:
    code = RoomRegistry.normalize(room_code)
    if code is None:
        raise HTTPException(status_code=404, detail="Invalid room code")
    return code


@app.get("/r/{room_code}/invite")
async def room_invite(room_code: str, request: Request):
    code = _room_code_or_404(room_code)
    return {"room": code, "url": join_url(request, code)}


@app.get("/r/{room_code}/qr.svg")
async def room_qr(room_code: str, request: Request):
    code = _room_code_or_404(room_code)
    buffer = io.BytesIO()
    segno.make(join_url(request, code), error="m").save(
        buffer, kind="svg", scale=8, border=2, dark="#0f172a", light="#ffffff"
    )
    return Response(buffer.getvalue(), media_type="image/svg+xml", headers={"Cache-Control": "no-store"})


# ---------- sending ----------

def drop_client(room: Room, client: Client) -> None:
    if room.remove_client(client, now_ms()):
        asyncio.create_task(close_quietly(client, 1011))
        schedule_devices(room)


async def close_quietly(client: Client, code: int) -> None:
    try:
        await client.ws.close(code=code)
    except Exception:
        pass


async def broadcast(room: Room, message: dict) -> None:
    clients = list(room.clients.values())
    results = await asyncio.gather(
        *(c.send(message, timeout=SEND_TIMEOUT_S) for c in clients), return_exceptions=True
    )
    for client, result in zip(clients, results):
        if isinstance(result, Exception):
            drop_client(room, client)


def schedule_devices(room: Room) -> None:
    """Send the device list at most once a second: phones report every 2s."""
    if room.devices_task is not None and not room.devices_task.done():
        return
    wait_ms = max(0.0, DEVICES_INTERVAL_MS - (now_ms() - room.last_devices_at))
    room.devices_task = asyncio.create_task(_send_devices(room, wait_ms / 1000.0))


async def _send_devices(room: Room, delay_s: float) -> None:
    if delay_s > 0:
        await asyncio.sleep(delay_s)
    room.last_devices_at = now_ms()
    await broadcast(room, room.devices_message())


# ---------- WebSocket ----------

def slog(event: str, room: Room, client: Client | None = None, **fields) -> None:
    if sync_log is not None:
        dev = {"dev": client.name, "cid": client.id} if client else {}
        sync_log.write(event, now_ms(), room=room.code, **dev, **fields)


def clean_name(name: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[\x00-\x1f\x7f]", "", name)).strip()[:40]


async def handle(room: Room, client: Client, msg: p.ClientMessage) -> None:
    now = now_ms()
    changed = False

    match msg:
        case p.Ping():
            t1 = now_ms()
            await client.send({"type": "pong", "t0": msg.t0, "t1": t1, "t2": now_ms()})
            return

        case p.Hello():
            stale = room.identify(client, msg.device_id, clean_name(msg.name) or "Device")
            for old in stale:
                asyncio.create_task(close_quietly(old, 4001))  # replaced by this connection
            schedule_devices(room)
            slog("hello", room, client, device=msg.device_id)
            return

        case p.Rename():
            client.name = clean_name(msg.name) or client.name
            schedule_devices(room)
            return

        case p.Report():
            client.report = msg.model_dump(exclude={"type"})
            schedule_devices(room)
            slog("report", room, client, **client.report)
            return

        case p.Diag():
            for event in msg.events:
                fields = dict(event)
                name = fields.pop("ev", None)
                if isinstance(name, str) and re.fullmatch(r"[a-z_]{1,24}", name):
                    slog("c_" + name, room, client, **{k: v for k, v in fields.items() if k.isidentifier()})
            return

        case p.Load() | p.QueueAdd():
            video_id = extract_youtube_id(msg.url)
            if video_id is None:
                raise RoomError("That doesn't look like a YouTube link.")
            try:
                info = await lookup_video(video_id)
            except VideoUnavailable as err:
                raise RoomError(str(err)) from None
            now = now_ms()  # the lookup took a moment
            if isinstance(msg, p.Load):
                changed = room.load(info.video_id, info.title, now)
            else:
                changed = room.queue_add(info.video_id, info.title, now)

        case p.QueueRemove():
            changed = room.queue_remove(msg.item_id)
        case p.QueuePlay():
            changed = room.queue_play(msg.item_id, now)
        case p.Next():
            changed = room.next(now)
        case p.Play():
            changed = room.play(now, msg.position)
        case p.Pause():
            changed = room.pause(now)
        case p.Seek():
            changed = room.seek(msg.position, now)
        case p.Ended():
            changed = room.ended(msg.item_id, now)
        case p.Meta():
            changed = room.set_meta(msg.video_id, msg.duration, msg.title)

    if changed:
        state = room.state_message()
        slog("room", room, client, cmd=msg.type, playing=state["is_playing"],
             start=state["start_server_time"], offset=state["pause_offset"], video=state["video_id"])
        await broadcast(room, state)


@app.websocket("/ws/{room_code}")
async def websocket_endpoint(websocket: WebSocket, room_code: str):
    await websocket.accept()
    code = RoomRegistry.normalize(room_code)
    if code is None:
        await websocket.send_json({"type": "error", "message": "Invalid room code."})
        await websocket.close(code=4400)
        return

    room = registry.get(code, now_ms())
    client = Client(ws=websocket)
    room.add_client(client)
    try:
        await client.send({"type": "welcome", "client_id": client.id, "room": code})
        await client.send(room.state_message())
        schedule_devices(room)

        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                break
            raw = message.get("text") or message.get("bytes") or b""
            try:
                await handle(room, client, p.parse_message(raw))
            except p.BadMessage as err:
                await client.send({"type": "error", "message": f"Bad message ({err})."})
            except RoomError as err:
                await client.send({"type": "error", "message": str(err)})
            except (WebSocketDisconnect, RuntimeError):
                raise
            except Exception:
                log.exception("Error handling a message in room %s", code)
                await client.send({"type": "error", "message": "Server error. Try again."})
    except (WebSocketDisconnect, RuntimeError, OSError, asyncio.TimeoutError):
        pass
    finally:
        # Always leave the room, whatever went wrong, so no ghost devices stay listed.
        if room.remove_client(client, now_ms()):
            schedule_devices(room)
        slog("leave", room, client)


# ---------- command line ----------

def main() -> None:
    parser = argparse.ArgumentParser(description="SyncSpeaker server")
    parser.add_argument("--host", default="0.0.0.0", help="address to listen on (default: all)")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--https", action="store_true", help="serve over HTTPS with a self-signed certificate")
    parser.add_argument("--cert", help="certificate file (e.g. from mkcert); implies HTTPS")
    parser.add_argument("--key", help="private key file for --cert")
    parser.add_argument("--log", nargs="?", const="", metavar="FILE",
                        help="write a sync log (default: logs/sync-<date-time>.jsonl)")
    args = parser.parse_args()

    global sync_log
    if args.log is not None:
        path = Path(args.log) if args.log else BASE_DIR / "logs" / time.strftime("sync-%Y%m%d-%H%M%S.jsonl")
        sync_log = SyncLog(path)

    import uvicorn

    ip = get_local_ip()
    ssl: dict[str, str] = {}
    if args.cert or args.key:
        if not (args.cert and args.key):
            parser.error("--cert and --key must be given together")
        ssl = {"ssl_certfile": args.cert, "ssl_keyfile": args.key}
    elif args.https:
        from sinc.certs import ensure_self_signed

        cert, key = ensure_self_signed(BASE_DIR / "certs", ip)
        ssl = {"ssl_certfile": str(cert), "ssl_keyfile": str(key)}

    scheme = "https" if ssl else "http"
    print("\n==========================================")
    print(f" On this computer:  {scheme}://localhost:{args.port}")
    print(f" On phones:         {scheme}://{ip}:{args.port}")
    if args.https and not args.cert:
        print(" (Phones will warn about the certificate once: choose")
        print("  'Show details' / 'Advanced' and continue to the site.)")
    if sync_log is not None:
        print(f" Sync log:          {sync_log.path}")
    print("==========================================\n", flush=True)
    # Connected phones would otherwise hold up Ctrl+C until they all leave.
    uvicorn.run(app, host=args.host, port=args.port, ws_max_size=65536, timeout_graceful_shutdown=2, **ssl)


if __name__ == "__main__":
    main()
