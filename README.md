# SyncSpeaker

Turn the phones in a room into one speaker system: everyone opens the same room and the same YouTube video plays in sync on all of them.

## Run it

Needs Python 3.10 or newer.

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python main.py
```

The server prints two addresses. Open the "On phones" one on each phone (every phone on the same Wi-Fi or hotspot as the computer).

### HTTPS (recommended)

Over plain HTTP, browsers won't let the page keep the screen on, so a phone that goes to sleep stops playing. Start the server with HTTPS instead:

```bash
.venv/bin/python main.py --https
```

This creates a self-signed certificate in `certs/` that covers this computer's network address. Each phone shows a certificate warning once. Choose "Show details" / "Advanced" and continue to the site. If the computer's address changes, a new certificate is made automatically.

To avoid the warning, make a certificate with [mkcert](https://github.com/FiloSottile/mkcert) and install its root certificate on the phones:

```bash
mkcert 192.168.1.14 localhost   # use the address the server prints
.venv/bin/python main.py --cert 192.168.1.14+1.pem --key 192.168.1.14+1-key.pem
```

Options: `--host` (default all interfaces), `--port` (default 8000), `--https`, `--cert`/`--key`.

## Use it

1. **Join:** the first phone picks a room code (a random one is filled in) and taps **Join room**.
2. **Invite:** tap **Invite** and scan the QR code with the other phones, or send them the link.
3. **Play:** paste a YouTube or YouTube Music link.
   - **Play now** starts it on every phone after a 3-second countdown.
   - **Add to queue** puts it in **Up next**. Queued tracks play one after another.
4. **Control:** anyone in the room can play, pause, seek, skip or change the queue.
5. **If a phone shows "Tap to start":** tap the button (or the video itself). Phones often block sound until they've been tapped once.

### Getting the sync tight

- **Videos are preloaded silently.** Every phone loads each video muted, pauses it, and waits at the start spot. Starting from there takes a steady ~60 ms, instead of the 0.5–1.5 s (different every time) a cold YouTube start takes.
- **Every start is checked.** About a second after playback starts, each phone measures how far off it is. If it's more than 45 ms off, it pauses for a moment and lines itself up again, at most twice. It does the same once after a buffering stall.
- **Each phone tunes itself.** Each phone learns its own start-up delay from these checks, so retries become rare after the first few starts.
- **The Devices list** shows every phone's status, its drift from the room, and its ping.
- **Phones with extra output delay need a manual offset.** A Bluetooth speaker, for example, can sound late even when the video is in sync. Open **This phone** and shift it earlier or later in 25 ms steps. The setting is saved on that phone.
- **When a phone drifts mid-song** by more than 150 ms, an "out of sync" banner appears with a **Re-sync** button. To have it re-sync by itself, turn on the automatic option under **This phone**.

## Limitations

- **Sync is best-effort.** In testing, starts landed within about ±30 ms of the room. Phones on busy Wi-Fi, and differences in speaker hardware, add more. The ear hears more than about 30 ms as an echo when the phones are close together.
- **Some videos can't be played.** Owners can block embedding; the app tells you when you add one.
- **Ads can break sync.** YouTube may show an ad on some phones and not others, which knocks those phones out of sync until they re-sync.
- **Screens must stay on.** Phones must keep the page open and the screen on. Mobile browsers stop YouTube in the background.
- **Rooms live in the server's memory.** They're lost when the server restarts. Phones reconnect by themselves, but the queue has to be added again.

## Development

```bash
.venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest
```

- `main.py`: web server, WebSocket handler, command line.
- `sinc/room.py`: room timeline and queue (no networking, unit-tested).
- `sinc/protocol.py`: validation for every message a phone can send.
- `sinc/youtube.py`: link parsing and the title/embeddable check.
- `sinc/certs.py`: self-signed certificate for `--https`.
- `static/js/`: the phone app as plain ES modules, with no build step:
  - `clock.js`: clock sync with the server.
  - `connection.js`: reconnecting WebSocket.
  - `player.js`: YouTube player wrapper.
  - `sync.js`: applies the room state and watches drift.
  - `calibration.js`: per-phone learned timing.
  - `ui.js`: rendering.
  - `main.js`: wiring.
- In the browser console, `window.sinc` gives access to the live engine, player and clock for debugging.

**How it works.** The server keeps one timeline per room: "play from position P starting at server time T". Each phone estimates its clock offset to the server NTP-style and turns that into a local start time. Commands are scheduled 0.8–3 s ahead so every phone has the message before playback starts.
