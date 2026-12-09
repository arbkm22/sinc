import pytest

from sinc.room import (
    EMPTY_ROOM_TTL_MS, LOAD_LEAD_MS, PLAY_LEAD_MS, SEEK_LEAD_MS,
    Client, Room, RoomError, RoomRegistry,
)

VID_A = "aaaaaaaaaaa"
VID_B = "bbbbbbbbbbb"
VID_C = "ccccccccccc"


def loaded_room(now=0.0) -> Room:
    room = Room("TEST", now)
    room.queue_add(VID_A, "A", now)  # becomes current, paused
    return room


def test_first_queued_track_becomes_current_and_paused():
    room = loaded_room()
    assert room.current.video_id == VID_A
    assert not room.is_playing
    assert room.queue == []


def test_pause_during_lead_in_keeps_position():
    room = loaded_room()
    room.seek(30.0, now=0)
    room.play(now=1000)  # starts at 1000 + PLAY_LEAD_MS
    room.pause(now=1300)  # before the start time
    assert room.pause_offset == 30.0


def test_pause_after_start_records_elapsed_time():
    room = loaded_room()
    room.seek(30.0, now=0)
    room.play(now=0)
    room.pause(now=room.start_server_time + 2500)
    assert room.pause_offset == pytest.approx(32.5)


def test_play_with_position_and_double_play_ignored():
    room = loaded_room()
    assert room.play(now=0, position=12.0)
    assert room.pause_offset == 12.0
    rev = room.rev
    assert not room.play(now=10)
    assert room.rev == rev


def test_play_is_scheduled_a_short_moment_ahead():
    room = loaded_room()
    room.play(now=1000)
    assert room.start_server_time == 1000 + PLAY_LEAD_MS
    assert PLAY_LEAD_MS <= 500  # responsive: phones are already preloaded and waiting
    room.pause(now=5000)
    room.play(now=6000)
    assert room.start_server_time == 6000 + PLAY_LEAD_MS


def test_position_is_known_at_any_moment():
    # Phones that get a message late work out where the song is from (X, T).
    room = loaded_room()
    room.seek(10.0, now=0)
    room.play(now=0)
    start = room.start_server_time
    assert room.position_at(start - 100) == 10.0  # not started yet
    assert room.position_at(start + 2500) == pytest.approx(12.5)


def test_seek_while_playing_reschedules_start():
    room = loaded_room()
    room.play(now=0)
    room.seek(40.0, now=5000)
    assert room.is_playing
    assert room.pause_offset == 40.0
    assert room.start_server_time == 5000 + SEEK_LEAD_MS


def test_seek_is_clamped_to_duration():
    room = loaded_room()
    room.set_meta(VID_A, 100.0, None)
    room.seek(500.0, now=0)
    assert room.pause_offset == 99.5


def test_rev_increases_on_every_change():
    room = loaded_room()
    revs = [room.rev]
    room.play(now=0); revs.append(room.rev)
    room.pause(now=5000); revs.append(room.rev)
    room.seek(3.0, now=6000); revs.append(room.rev)
    assert revs == sorted(set(revs))


def test_load_replaces_current_and_autoplays():
    room = loaded_room()
    room.queue_add(VID_B, "B", 0)
    room.load(VID_C, "C", now=1000)
    assert room.current.video_id == VID_C
    assert room.is_playing
    assert room.start_server_time == 1000 + LOAD_LEAD_MS
    assert [t.video_id for t in room.queue] == [VID_B]


def test_queue_next_remove_and_play():
    room = loaded_room()
    room.queue_add(VID_B, "B", 0)
    room.queue_add(VID_C, "C", 0)
    b_id, c_id = (t.id for t in room.queue)

    assert room.queue_play(c_id, now=0)
    assert room.current.video_id == VID_C
    assert [t.id for t in room.queue] == [b_id]

    assert room.queue_remove(b_id)
    assert room.queue == []
    assert not room.queue_remove(b_id)
    assert not room.next(now=0)


def test_ended_advances_once():
    room = loaded_room()
    room.queue_add(VID_B, "B", 0)
    room.set_meta(VID_A, 10.0, None)
    room.play(now=0)
    first_item = room.current.id
    end = room.start_server_time + 10_000

    assert room.ended(first_item, now=end)
    assert room.current.video_id == VID_B
    assert room.is_playing
    # A second phone reporting the same end must not skip track B.
    assert not room.ended(first_item, now=end + 100)
    assert room.current.video_id == VID_B


def test_early_ended_report_is_ignored():
    room = loaded_room()
    room.queue_add(VID_B, "B", 0)
    room.set_meta(VID_A, 100.0, None)
    room.play(now=0)
    assert not room.ended(room.current.id, now=room.start_server_time + 50_000)
    assert room.current.video_id == VID_A


def test_ended_for_a_track_that_just_started_is_ignored():
    # A phone whose player still shows "ended" from the previous track must
    # not end the next one before it has played (duration not known yet).
    room = loaded_room()
    room.queue_add(VID_B, "B", 0)
    room.play(now=0)
    room.ended(room.current.id, now=60_000)  # A ends, B starts with a lead-in
    assert room.current.video_id == VID_B
    assert not room.ended(room.current.id, now=60_500)
    assert room.is_playing and room.current.video_id == VID_B


def test_ended_with_empty_queue_stops_at_start():
    room = loaded_room()
    room.play(now=0)
    assert room.ended(room.current.id, now=60_000)
    assert not room.is_playing
    assert room.pause_offset == 0.0
    assert room.current.video_id == VID_A


def test_meta_only_fills_missing_values_for_current_video():
    room = Room("TEST", 0)
    room.queue_add(VID_A, None, 0)
    assert room.set_meta(VID_A, 200.0, "Title")
    assert room.duration == 200.0 and room.current.title == "Title"
    assert not room.set_meta(VID_A, 300.0, "Other")
    assert not room.set_meta(VID_B, 100.0, "Wrong video")


def test_queue_limit():
    room = loaded_room()
    with pytest.raises(RoomError):
        for _ in range(1000):
            room.queue_add(VID_B, None, 0)


def test_identify_replaces_older_connection_from_same_device():
    room = Room("TEST", 0)
    old, new, other = Client(ws=None), Client(ws=None), Client(ws=None)
    for c in (old, new, other):
        room.add_client(c)
    room.identify(old, "dev-1", "Phone")
    room.identify(other, "dev-2", "Tablet")
    stale = room.identify(new, "dev-1", "Phone")
    assert stale == [old]
    assert set(room.clients) == {new.id, other.id}


def test_room_codes():
    assert RoomRegistry.normalize(" abc12 ") == "ABC12"
    assert RoomRegistry.normalize("PARTY") == "PARTY"
    for bad in ("", "AB", "A" * 13, "AB-12", "../x"):
        assert RoomRegistry.normalize(bad) is None


def test_empty_rooms_expire():
    registry = RoomRegistry()
    room = registry.get("ROOM1", now=0)
    client = Client(ws=None)
    room.add_client(client)
    room.remove_client(client, now=1000)
    registry.get("OTHER", now=1000 + EMPTY_ROOM_TTL_MS - 1)
    assert "ROOM1" in registry.rooms
    registry.get("OTHER", now=1000 + EMPTY_ROOM_TTL_MS + 1)
    assert "ROOM1" not in registry.rooms
