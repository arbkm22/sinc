"""End-to-end tests over a real WebSocket (FastAPI's test client)."""

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import main
from sinc.room import RoomRegistry
from sinc.youtube import VideoInfo, VideoUnavailable

VIDEO_URL = "https://youtu.be/dQw4w9WgXcQ"


@pytest.fixture(autouse=True)
def fresh_server(monkeypatch):
    monkeypatch.setattr(main, "registry", RoomRegistry())
    monkeypatch.setattr(main, "DEVICES_INTERVAL_MS", 0.0)

    async def fake_lookup(video_id, timeout=3.0):
        if video_id == "NoEmbed0000":
            raise VideoUnavailable("embedding disabled")
        return VideoInfo(video_id, f"Title {video_id}")

    monkeypatch.setattr(main, "lookup_video", fake_lookup)


@pytest.fixture
def client():
    with TestClient(main.app) as c:
        yield c


def recv(ws, msg_type):
    """Read messages until one of the given type arrives."""
    for _ in range(50):
        msg = ws.receive_json()
        if msg["type"] == msg_type:
            return msg
    raise AssertionError(f"no {msg_type} message")


def recv_devices(ws, count):
    for _ in range(50):
        msg = recv(ws, "devices")
        if len(msg["devices"]) == count:
            return msg
    raise AssertionError(f"device list never reached {count}")


def join(client, room="TEST", device="dev"):
    ws = client.websocket_connect(f"/ws/{room}")
    ws.__enter__()
    welcome = recv(ws, "welcome")
    state = recv(ws, "state")
    ws.send_json({"type": "hello", "device_id": device, "name": device})
    return ws, welcome, state


def test_pages_and_qr(client):
    assert client.get("/").status_code == 200
    assert client.get("/r/ABCDE").status_code == 200
    invite = client.get("/r/abcde/invite").json()
    assert invite["room"] == "ABCDE" and invite["url"].endswith("/r/ABCDE")
    assert "localhost" not in invite["url"] and "testserver" in invite["url"]
    qr = client.get("/r/ABCDE/qr.svg")
    assert qr.status_code == 200 and qr.headers["content-type"].startswith("image/svg+xml")
    assert b"<svg" in qr.content
    assert client.get("/r/bad!code/qr.svg").status_code == 404
    assert client.get("/static/js/main.js").status_code == 200


def test_invalid_room_code_is_refused(client):
    with client.websocket_connect("/ws/no!") as ws:
        assert ws.receive_json()["type"] == "error"
        with pytest.raises(WebSocketDisconnect) as exc:
            ws.receive_json()
        assert exc.value.code == 4400


def test_bad_messages_get_an_error_and_keep_the_connection(client):
    a, _, _ = join(client, device="a")
    b, _, _ = join(client, device="b")
    recv_devices(a, 2)

    for raw in ['{"type":"ping"}', "garbage", '{"type":"seek","position":"inf"}']:
        b.send_text(raw)
        assert recv(b, "error")["message"].startswith("Bad message")

    # Still connected and still counted exactly once.
    b.send_json({"type": "ping", "t0": 1.0})
    assert recv(b, "pong")["t0"] == 1.0
    b.send_json({"type": "report", "status": "playing", "drift_ms": 12})
    devices = recv_devices(a, 2)["devices"]
    assert {d["name"] for d in devices} == {"a", "b"}

    b.__exit__(None, None, None)
    assert len(recv_devices(a, 1)["devices"]) == 1
    a.__exit__(None, None, None)


def test_everyone_gets_the_same_state(client):
    a, _, _ = join(client, device="a")
    b, _, _ = join(client, device="b")

    a.send_json({"type": "queue_add", "url": VIDEO_URL})
    sa, sb = recv(a, "state"), recv(b, "state")
    assert sa == sb
    assert sa["video_id"] == "dQw4w9WgXcQ" and sa["title"] == "Title dQw4w9WgXcQ"
    assert not sa["is_playing"]

    b.send_json({"type": "play"})
    sa, sb = recv(a, "state"), recv(b, "state")
    assert sa == sb and sa["is_playing"] and sa["rev"] > 0

    a.send_json({"type": "load", "url": "not a link"})
    assert "YouTube link" in recv(a, "error")["message"]
    a.send_json({"type": "load", "url": "https://youtu.be/NoEmbed0000"})
    assert recv(a, "error")["message"] == "embedding disabled"

    for ws in (a, b):
        ws.__exit__(None, None, None)


def test_same_device_reconnecting_replaces_old_connection(client):
    old, _, _ = join(client, device="phone")
    other, _, _ = join(client, device="tablet")
    recv_devices(other, 2)

    new, _, _ = join(client, device="phone")
    with pytest.raises(WebSocketDisconnect) as exc:
        while True:
            old.receive_json()
    assert exc.value.code == 4001
    old.__exit__(None, None, None)
    assert len(recv_devices(other, 2)["devices"]) == 2

    for ws in (new, other):
        ws.__exit__(None, None, None)


def test_sync_log_records_commands_reports_and_device_events(client, monkeypatch, tmp_path):
    import json

    from sinc.synclog import SyncLog

    path = tmp_path / "sync.jsonl"
    monkeypatch.setattr(main, "sync_log", SyncLog(path))
    ws, _, _ = join(client, device="phone")
    ws.send_json({"type": "load", "url": VIDEO_URL})
    recv(ws, "state")
    ws.send_json({"type": "report", "status": "playing", "drift_ms": 12})
    ws.send_json({"type": "diag", "events": [
        {"ev": "fire", "st": 1234.5, "late": 0.4, "hidden": False},
        {"ev": "Bad Name", "x": 1},  # not logged: bad event name
    ]})
    ws.send_json({"type": "ping", "t0": 1})
    recv(ws, "pong")  # everything before it has been handled
    ws.__exit__(None, None, None)

    records = [json.loads(line) for line in path.read_text().splitlines()]
    events = [r["ev"] for r in records]
    assert events[:4] == ["hello", "room", "report", "c_fire"]
    room = records[1]
    assert room["cmd"] == "load" and room["playing"] is True and room["dev"] == "phone"
    assert records[3] == {**records[3], "st": 1234.5, "late": 0.4, "hidden": False}
    assert "c_Bad Name" not in events
