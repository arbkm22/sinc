"""Messages a phone may send to the server, validated with pydantic.

Every position and time must be a finite number, so a bad value can never
reach the room state (and from there every other phone).
"""

from __future__ import annotations

from typing import Annotated, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, TypeAdapter, ValidationError

MAX_POSITION_S = 24 * 3600

Position = Annotated[FiniteFloat, Field(ge=0, le=MAX_POSITION_S)]
Millis = Annotated[FiniteFloat, Field(ge=-600_000, le=600_000)]
Url = Annotated[str, Field(min_length=1, max_length=500)]
ItemId = Annotated[str, Field(min_length=1, max_length=32)]
Name = Annotated[str, Field(max_length=40)]


class _Message(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)


class Hello(_Message):
    type: Literal["hello"]
    device_id: Annotated[str, Field(min_length=1, max_length=64)]
    name: Name = ""


class Ping(_Message):
    type: Literal["ping"]
    t0: FiniteFloat


class Load(_Message):
    """Play this link now, replacing whatever is playing."""

    type: Literal["load"]
    url: Url


class QueueAdd(_Message):
    type: Literal["queue_add"]
    url: Url


class QueueRemove(_Message):
    type: Literal["queue_remove"]
    item_id: ItemId


class QueuePlay(_Message):
    type: Literal["queue_play"]
    item_id: ItemId


class Next(_Message):
    type: Literal["next"]


class Play(_Message):
    type: Literal["play"]
    position: Position | None = None


class Pause(_Message):
    type: Literal["pause"]


class Seek(_Message):
    type: Literal["seek"]
    position: Position


class Ended(_Message):
    """This phone's player reached the end of the current item."""

    type: Literal["ended"]
    item_id: ItemId


class Meta(_Message):
    """Details only the player knows: duration and title of the current video."""

    type: Literal["meta"]
    video_id: Annotated[str, Field(min_length=11, max_length=11)]
    duration: Annotated[FiniteFloat, Field(gt=0, le=MAX_POSITION_S)] | None = None
    title: Annotated[str, Field(max_length=200)] | None = None


class Report(_Message):
    """How this phone is doing, for the device panel."""

    type: Literal["report"]
    status: Annotated[str, Field(pattern=r"^[a-z_]{1,20}$")]
    drift_ms: Millis | None = None
    rtt_ms: Annotated[FiniteFloat, Field(ge=0, le=60_000)] | None = None
    start_latency_ms: Millis | None = None
    nudge_ms: Millis | None = None


class Rename(_Message):
    type: Literal["rename"]
    name: Annotated[str, Field(min_length=1, max_length=40)]


DiagValue = Union[bool, FiniteFloat, Annotated[str, Field(max_length=300)], None]
DiagEvent = Annotated[dict[Annotated[str, Field(max_length=24)], DiagValue], Field(max_length=24)]


class Diag(_Message):
    """Timing events from this phone, for the server's sync log (`--log`)."""

    type: Literal["diag"]
    events: Annotated[list[DiagEvent], Field(max_length=100)]


ClientMessage = Annotated[
    Union[
        Hello, Ping, Load, QueueAdd, QueueRemove, QueuePlay, Next,
        Play, Pause, Seek, Ended, Meta, Report, Rename, Diag,
    ],
    Field(discriminator="type"),
]

_adapter: TypeAdapter[ClientMessage] = TypeAdapter(ClientMessage)


class BadMessage(ValueError):
    """The message wasn't JSON, or didn't match any known message."""


def parse_message(raw: str | bytes) -> ClientMessage:
    try:
        return _adapter.validate_json(raw)
    except ValidationError as err:
        first = err.errors()[0]
        if first["type"] == "json_invalid":
            raise BadMessage("not valid JSON") from None
        if first["type"] in ("union_tag_invalid", "union_tag_not_found"):
            raise BadMessage("unknown message type") from None
        where = ".".join(str(part) for part in first["loc"])
        raise BadMessage(f"{where}: {first['msg']}") from None
