import re
import time
import socket
from pathlib import Path
from typing import Dict, Set

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse

app = FastAPI()

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
STATIC_DIR.mkdir(exist_ok=True)

YOUTUBE_REGEX = re.compile(
    r"(?:youtube\.com/(?:watch\?.*v=|embed/|shorts/|live/)|youtu\.be/)([A-Za-z0-9_-]{11})"
)


def extract_youtube_id(text: str) -> str | None:
    text = text.strip()
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", text):
        return text
    match = YOUTUBE_REGEX.search(text)
    return match.group(1) if match else None


class Room:
    def __init__(self):
        self.clients: Set[WebSocket] = set()
        self.video_id: str | None = None
        self.is_playing: bool = False
        self.start_server_time: float = 0.0  # ms since epoch
        self.pause_offset: float = 0.0       # seconds into video

    def to_dict(self):
        return {
            "type": "state",
            "video_id": self.video_id,
            "is_playing": self.is_playing,
            "start_server_time": self.start_server_time,
            "pause_offset": self.pause_offset,
            "clients_count": len(self.clients),
        }

    async def broadcast(self, message: dict):
        dead = []
        for ws in list(self.clients):
            try:
                await ws.send_json(message)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.clients.discard(ws)


rooms: Dict[str, Room] = {}


def get_room(room_id: str) -> Room:
    room_id = room_id.strip().upper() or "PARTY"
    if room_id not in rooms:
        rooms[room_id] = Room()
    return rooms[room_id]


def now_ms() -> float:
    return time.time() * 1000.0


@app.get("/")
async def index():
    return FileResponse(STATIC_DIR / "index.html")


@app.websocket("/ws/{room_id}")
async def websocket_endpoint(websocket: WebSocket, room_id: str):
    await websocket.accept()
    room = get_room(room_id)
    room.clients.add(websocket)

    await room.broadcast(room.to_dict())

    try:
        while True:
            data = await websocket.receive_json()
            msg_type = data.get("type")

            # 1. Clock Sync Ping
            if msg_type == "ping":
                t1 = now_ms()
                await websocket.send_json({
                    "type": "pong",
                    "t0": data["t0"],
                    "t1": t1,
                    "t2": now_ms(),
                })

            # 2. Load a YouTube Video
            elif msg_type == "load_video":
                vid = extract_youtube_id(data.get("url", ""))
                if vid:
                    room.video_id = vid
                    room.is_playing = False
                    room.pause_offset = 0.0
                    room.start_server_time = 0.0
                    await room.broadcast(room.to_dict())
                else:
                    await websocket.send_json({
                        "type": "error",
                        "message": "Invalid YouTube link. Please paste a valid YouTube URL.",
                    })

            # 3. Play (scheduled 1.2s ahead so all phones start together)
            elif msg_type == "play":
                if room.video_id and not room.is_playing:
                    room.is_playing = True
                    room.start_server_time = now_ms() + 1200.0
                    await room.broadcast(room.to_dict())

            # 4. Pause
            elif msg_type == "pause":
                if room.is_playing:
                    elapsed = (now_ms() - room.start_server_time) / 1000.0
                    room.pause_offset = max(0.0, room.pause_offset + elapsed)
                    room.is_playing = False
                    await room.broadcast(room.to_dict())

            # 5. Seek
            elif msg_type == "seek":
                new_pos = max(0.0, float(data.get("position", 0.0)))
                room.pause_offset = new_pos
                if room.is_playing:
                    room.start_server_time = now_ms() + 800.0
                await room.broadcast(room.to_dict())

    except WebSocketDisconnect:
        room.clients.discard(websocket)
        await room.broadcast(room.to_dict())


def get_local_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


if __name__ == "__main__":
    import uvicorn
    ip = get_local_ip()
    print("\n==========================================")
    print(f" Local PC URL:     http://localhost:8000")
    print(f" Open on Phones:   http://{ip}:8000")
    print("==========================================\n")
    uvicorn.run(app, host="0.0.0.0", port=8000)
