"""Room state: what is playing, from where, and who is listening.

The room keeps one timeline: "play `pause_offset` seconds into the current
track, starting at server time `start_server_time`". Phones sync their clocks to
the server and turn that into a local start time.

Every command takes `now` (server milliseconds) so the logic can be tested
without sockets or real time. Commands return True when the shared state
changed and needs to be sent to every phone.
"""

from __future__ import annotations

import asyncio
import itertools
import json
import re
import secrets
import time
from dataclasses import dataclass, field
from typing import Any

# Starts are scheduled a little ahead so every phone has the message in time.
# A phone that gets it late still lands in the right place: it works out where
# the song is by then and starts there.
# Every phone must get the message and press play before the start moment. An
# iPhone on Wi-Fi measured up to 170 ms to get it and 270 ms to resume; after a
# seek it needs about 700 ms to start.
PLAY_LEAD_MS = 500.0
SEEK_LEAD_MS = 1000.0
LOAD_LEAD_MS = 2500.0  # a new video must preload on every phone, or its start gets cut off
ENDED_TOLERANCE_S = 3.0  # ignore "ended" reports from phones this far ahead of the room
MIN_PLAYED_S = 5.0  # duration unknown: ignore "ended" until the track has played this long
EMPTY_ROOM_TTL_MS = 15 * 60 * 1000.0
MAX_QUEUE = 200
ROOM_CODE_RE = re.compile(r"^[A-Z0-9]{3,12}$")


def now_ms() -> float:
    """Server clock. Monotonic, so it can't jump when the system clock is corrected."""
    return time.monotonic() * 1000.0


class RoomError(Exception):
    """A command that can't be done, with a message to show the user."""


@dataclass
class Track:
    id: str
    video_id: str
    title: str | None = None

    def to_dict(self) -> dict:
        return {"id": self.id, "video_id": self.video_id, "title": self.title}


@dataclass(eq=False)
class Client:
    """One connected phone or browser tab."""

    ws: Any
    id: str = field(default_factory=lambda: secrets.token_hex(4))
    device_id: str | None = None
    name: str = "Device"
    report: dict = field(default_factory=dict)
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    async def send(self, message: dict, timeout: float | None = None) -> None:
        text = json.dumps(message, allow_nan=False, separators=(",", ":"))
        async with self.send_lock:
            if timeout is None:
                await self.ws.send_text(text)
            else:
                await asyncio.wait_for(self.ws.send_text(text), timeout)

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "status": self.report.get("status", "joining"),
            "drift_ms": self.report.get("drift_ms"),
            "rtt_ms": self.report.get("rtt_ms"),
            "start_latency_ms": self.report.get("start_latency_ms"),
            "nudge_ms": self.report.get("nudge_ms"),
        }


class Room:
    def __init__(self, code: str, now: float):
        self.code = code
        self.clients: dict[str, Client] = {}
        self.current: Track | None = None
        self.queue: list[Track] = []
        self.duration: float | None = None
        self.is_playing = False
        self.start_server_time = 0.0
        self.pause_offset = 0.0
        self.rev = 0
        self.empty_since: float | None = now
        self._track_ids = itertools.count(1)
        # Used by the server to throttle device-list broadcasts.
        self.devices_task: asyncio.Task | None = None
        self.last_devices_at = 0.0

    # ---------- messages ----------

    def state_message(self) -> dict:
        current = self.current
        return {
            "type": "state",
            "rev": self.rev,
            "item_id": current.id if current else None,
            "video_id": current.video_id if current else None,
            "title": current.title if current else None,
            "duration": self.duration,
            "is_playing": self.is_playing,
            "start_server_time": self.start_server_time,
            "pause_offset": self.pause_offset,
            "queue": [track.to_dict() for track in self.queue],
        }

    def devices_message(self) -> dict:
        return {"type": "devices", "devices": [c.to_dict() for c in self.clients.values()]}

    # ---------- clients ----------

    def add_client(self, client: Client) -> None:
        self.clients[client.id] = client
        self.empty_since = None

    def remove_client(self, client: Client, now: float) -> bool:
        removed = self.clients.pop(client.id, None) is not None
        if not self.clients and self.empty_since is None:
            self.empty_since = now
        return removed

    def identify(self, client: Client, device_id: str, name: str) -> list[Client]:
        """Record who the client is. Returns older connections from the same
        device (a phone that reconnected before its old socket timed out)."""
        client.device_id = device_id
        client.name = name
        stale = [
            other for other in self.clients.values()
            if other is not client and other.device_id == device_id
        ]
        for other in stale:
            self.clients.pop(other.id, None)
        return stale

    # ---------- timeline ----------

    def position_at(self, now: float) -> float:
        if not self.is_playing:
            return self.pause_offset
        return self.pause_offset + max(0.0, now - self.start_server_time) / 1000.0

    def _clamp(self, position: float) -> float:
        position = max(0.0, position)
        if self.duration:
            position = min(position, max(0.0, self.duration - 0.5))
        return position

    def _changed(self) -> bool:
        self.rev += 1
        return True

    def _new_track(self, video_id: str, title: str | None) -> Track:
        return Track(id=f"t{next(self._track_ids)}", video_id=video_id, title=title)

    def _start(self, track: Track, now: float, autoplay: bool) -> None:
        self.current = track
        self.duration = None
        self.pause_offset = 0.0
        self.is_playing = autoplay
        self.start_server_time = now + LOAD_LEAD_MS if autoplay else 0.0

    def play(self, now: float, position: float | None = None) -> bool:
        if self.current is None or self.is_playing:
            return False
        if position is not None:
            self.pause_offset = self._clamp(position)
        self.is_playing = True
        self.start_server_time = now + PLAY_LEAD_MS
        return self._changed()

    def pause(self, now: float) -> bool:
        if not self.is_playing:
            return False
        # position_at never goes backwards, so pausing during the lead-in keeps the offset.
        self.pause_offset = self._clamp(self.position_at(now))
        self.is_playing = False
        return self._changed()

    def seek(self, position: float, now: float) -> bool:
        if self.current is None:
            return False
        self.pause_offset = self._clamp(position)
        if self.is_playing:
            self.start_server_time = now + SEEK_LEAD_MS
        return self._changed()

    # ---------- tracks and queue ----------

    def load(self, video_id: str, title: str | None, now: float) -> bool:
        """Play this video now. The current track is replaced; the queue stays."""
        self._start(self._new_track(video_id, title), now, autoplay=True)
        return self._changed()

    def queue_add(self, video_id: str, title: str | None, now: float) -> bool:
        if len(self.queue) >= MAX_QUEUE:
            raise RoomError("The queue is full.")
        track = self._new_track(video_id, title)
        if self.current is None:
            self._start(track, now, autoplay=False)
        else:
            self.queue.append(track)
        return self._changed()

    def queue_remove(self, item_id: str) -> bool:
        before = len(self.queue)
        self.queue = [t for t in self.queue if t.id != item_id]
        return self._changed() if len(self.queue) != before else False

    def queue_play(self, item_id: str, now: float) -> bool:
        for index, track in enumerate(self.queue):
            if track.id == item_id:
                del self.queue[index]
                self._start(track, now, autoplay=True)
                return self._changed()
        return False

    def next(self, now: float) -> bool:
        if not self.queue:
            return False
        self._start(self.queue.pop(0), now, autoplay=True)
        return self._changed()

    def ended(self, item_id: str, now: float) -> bool:
        """A phone finished the current track. Every phone reports it, so only
        the first matching report counts, and early reports are ignored."""
        if self.current is None or self.current.id != item_id or not self.is_playing:
            return False
        position = self.position_at(now)
        if self.duration is not None and position < self.duration - ENDED_TOLERANCE_S:
            return False
        if self.duration is None and position < MIN_PLAYED_S:
            return False
        if self.queue:
            self._start(self.queue.pop(0), now, autoplay=True)
        else:
            self.is_playing = False
            self.pause_offset = 0.0  # ready to play again from the top
        return self._changed()

    def set_meta(self, video_id: str, duration: float | None, title: str | None) -> bool:
        if self.current is None or self.current.video_id != video_id:
            return False
        changed = False
        if duration and self.duration is None:
            self.duration = duration
            changed = True
        if title and not self.current.title:
            self.current.title = title
            changed = True
        return self._changed() if changed else False


class RoomRegistry:
    def __init__(self) -> None:
        self.rooms: dict[str, Room] = {}

    @staticmethod
    def normalize(code: str) -> str | None:
        code = code.strip().upper()
        return code if ROOM_CODE_RE.fullmatch(code) else None

    def get(self, code: str, now: float) -> Room:
        self.prune(now)
        room = self.rooms.get(code)
        if room is None:
            room = self.rooms[code] = Room(code, now)
        return room

    def prune(self, now: float) -> None:
        expired = [
            code for code, room in self.rooms.items()
            if not room.clients
            and room.empty_since is not None
            and now - room.empty_since > EMPTY_ROOM_TTL_MS
        ]
        for code in expired:
            del self.rooms[code]
