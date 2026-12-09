import json

import pytest

from sinc.protocol import BadMessage, Ping, Play, Seek, parse_message
from sinc.youtube import extract_youtube_id


def test_valid_messages_parse():
    assert isinstance(parse_message('{"type":"ping","t0":12.5}'), Ping)
    assert parse_message('{"type":"seek","position":30}') == Seek(type="seek", position=30.0)
    assert parse_message('{"type":"play"}').position is None
    assert isinstance(parse_message(b'{"type":"play","position":null}'), Play)


@pytest.mark.parametrize(
    "raw",
    [
        "not json",
        "[]",
        '{"type":"dance"}',
        '{"type":"ping"}',  # missing t0: used to crash the handler
        '{"type":"seek","position":"inf"}',
        '{"type":"seek","position":"nan"}',
        '{"type":"seek","position":Infinity}',
        '{"type":"seek","position":-1}',
        '{"type":"seek","position":"abc"}',
        '{"type":"play","position":1e308}',
        '{"type":"report","status":"<script>"}',
        json.dumps({"type": "load", "url": "x" * 600}),
    ],
)
def test_bad_messages_are_rejected(raw):
    with pytest.raises(BadMessage):
        parse_message(raw)


@pytest.mark.parametrize(
    "text",
    [
        "dQw4w9WgXcQ",
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://www.youtube.com/watch?list=PL123&v=dQw4w9WgXcQ&t=42s",
        "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://music.youtube.com/watch?v=dQw4w9WgXcQ&feature=share",
        "https://youtu.be/dQw4w9WgXcQ?si=abc",
        "https://www.youtube.com/shorts/dQw4w9WgXcQ",
        "https://www.youtube.com/live/dQw4w9WgXcQ",
        "https://www.youtube.com/embed/dQw4w9WgXcQ",
        "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
        "  https://youtu.be/dQw4w9WgXcQ  ",
    ],
)
def test_extract_youtube_id(text):
    assert extract_youtube_id(text) == "dQw4w9WgXcQ"


@pytest.mark.parametrize(
    "text",
    ["", "hello", "https://example.com/watch?v=dQw4w9WgXcQ", "https://youtu.be/short", "https://youtu.be/dQw4w9WgXcQX"],
)
def test_extract_youtube_id_rejects_junk(text):
    assert extract_youtube_id(text) is None


def test_diag_events_are_limited():
    from sinc.protocol import BadMessage, Diag, parse_message

    msg = parse_message('{"type":"diag","events":[{"ev":"fire","late":1.5,"hidden":true,"ua":"x"}]}')
    assert isinstance(msg, Diag) and msg.events[0]["hidden"] is True
    with pytest.raises(BadMessage):
        parse_message('{"type":"diag","events":[{"ev":"x","n":Infinity}]}')
    with pytest.raises(BadMessage):
        parse_message('{"type":"diag","events":[{"ev":"x","nested":{"a":1}}]}')
