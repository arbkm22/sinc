"""YouTube helpers: pull a video id out of a link, and look up its title."""

from __future__ import annotations

import asyncio
import json
import re
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass

_ID = r"[A-Za-z0-9_-]{11}"
_ID_RE = re.compile(_ID)
_URL_RE = re.compile(
    r"(?:(?:youtube(?:-nocookie)?\.com)/(?:watch\?(?:[^#]*&)?v=|embed/|shorts/|live/|v/)|youtu\.be/)"
    r"(" + _ID + r")(?![A-Za-z0-9_-])"
)

OEMBED_URL = "https://www.youtube.com/oembed"


def extract_youtube_id(text: str) -> str | None:
    """Return the 11-character video id from a YouTube link or a bare id."""
    text = text.strip()
    if _ID_RE.fullmatch(text):
        return text
    match = _URL_RE.search(text)
    return match.group(1) if match else None


class VideoUnavailable(Exception):
    """YouTube says this video can't be played in an embedded player."""


@dataclass(frozen=True)
class VideoInfo:
    video_id: str
    title: str | None


def _fetch_title(video_id: str, timeout: float) -> str | None:
    query = urllib.parse.urlencode(
        {"url": f"https://www.youtube.com/watch?v={video_id}", "format": "json"}
    )
    request = urllib.request.Request(
        f"{OEMBED_URL}?{query}", headers={"User-Agent": "SyncSpeaker/1.0"}
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            title = json.loads(response.read().decode("utf-8")).get("title")
            return title[:200] if isinstance(title, str) else None
    except urllib.error.HTTPError as err:
        if err.code == 401:
            raise VideoUnavailable(
                "The owner has turned off embedding for this video. Try another upload."
            ) from None
        if err.code == 403:
            raise VideoUnavailable("This video is private or can't be embedded.") from None
        if err.code in (400, 404):
            raise VideoUnavailable("Video not found. Check the link.") from None
        return None
    except (urllib.error.URLError, OSError, ValueError):
        # No internet on the server, or a hiccup: let the phones try anyway.
        return None


async def lookup_video(video_id: str, timeout: float = 3.0) -> VideoInfo:
    """Check the video can be embedded and fetch its title (title is None if unknown)."""
    title = await asyncio.to_thread(_fetch_title, video_id, timeout)
    return VideoInfo(video_id=video_id, title=title)
