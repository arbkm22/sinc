// Rendering only: takes data, updates the page. No networking or player calls.

import { $, formatTime } from "./util.js";

const IN_SYNC_MS = 80; // green in the device list
const CLOSE_MS = 250; // amber up to here, red beyond

const STATUS_TEXT = {
  joining: "joining",
  syncing: "syncing clock",
  idle: "idle",
  paused: "paused",
  starting: "starting",
  buffering: "buffering",
  playing: "playing",
  needs_tap: "needs a tap",
  error: "player error",
  background: "in background",
};

const CONNECTION_TEXT = {
  connecting: "Connecting…",
  connected: "Connected",
  reconnecting: "Reconnecting…",
  replaced: "Open in another tab. Tap to use here",
  failed: "Can't join this room",
};

let toastTimer = null;

export function toast(message, kind = "info") {
  const el = $("toast");
  el.textContent = message;
  el.className = `toast ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), kind === "error" ? 6000 : 3500);
}

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export function formatDrift(ms) {
  const rounded = Math.round(Math.abs(ms));
  return `${ms >= 0 ? "+" : "−"}${rounded} ms`;
}

export function renderConnection(status) {
  $("connStatus").className = `conn ${status}`;
  $("connText").textContent = CONNECTION_TEXT[status] ?? status;
}

export function renderRoomState(state) {
  const hasVideo = Boolean(state?.video_id);
  $("ytPlaceholder").classList.toggle("hidden", hasVideo);
  $("nowTitle").textContent = hasVideo ? state.title || `YouTube video ${state.video_id}` : "";

  const playPause = $("playPauseBtn");
  playPause.disabled = !hasVideo;
  playPause.textContent = state?.is_playing ? "⏸ Pause" : "▶ Play";
  playPause.className = state?.is_playing ? "secondary" : "green";
  $("nextBtn").disabled = !state?.queue?.length;

  const queue = state?.queue ?? [];
  const list = $("queueList");
  list.replaceChildren(
    ...queue.map((item, index) => {
      const li = node("li");
      li.dataset.id = item.id;
      const title = node("span", "grow", item.title || `YouTube video ${item.video_id}`);
      title.title = title.textContent;
      const play = node("button", "secondary small", "▶");
      play.type = "button";
      play.dataset.action = "play";
      play.title = "Play now";
      const remove = node("button", "secondary small", "✕");
      remove.type = "button";
      remove.dataset.action = "remove";
      remove.title = "Remove from queue";
      li.append(node("span", "num", `${index + 1}.`), title, play, remove);
      return li;
    }),
  );
  $("queueEmpty").classList.toggle("hidden", queue.length > 0);
  $("queueCount").textContent = queue.length ? `(${queue.length})` : "";
}

function deviceHealth(d) {
  if (d.status === "playing") {
    if (d.drift_ms == null) return "warn";
    const drift = Math.abs(d.drift_ms);
    return drift < IN_SYNC_MS ? "good" : drift < CLOSE_MS ? "warn" : "bad";
  }
  if (d.status === "needs_tap" || d.status === "error") return "bad";
  if (["buffering", "starting", "syncing", "joining", "background"].includes(d.status)) return "warn";
  return "";
}

export function renderDevices(devices, myId) {
  const sorted = [...devices].sort(
    (a, b) => (b.id === myId) - (a.id === myId) || a.name.localeCompare(b.name),
  );
  $("devicesList").replaceChildren(
    ...sorted.map((d) => {
      const li = node("li");
      li.append(node("span", `dot ${deviceHealth(d)}`));
      const name = node("span", "grow", d.name);
      if (d.id === myId) name.append(node("span", "you", "(this phone)"));
      let meta = STATUS_TEXT[d.status] ?? d.status;
      if (d.status === "playing" && d.drift_ms != null) meta += ` · ${formatDrift(d.drift_ms)}`;
      if (d.rtt_ms != null) meta += ` · ping ${Math.round(d.rtt_ms)} ms`;
      li.append(name, node("span", "meta", meta));
      return li;
    }),
  );
  const playing = devices.filter((d) => d.status === "playing");
  const inSync = playing.filter((d) => d.drift_ms != null && Math.abs(d.drift_ms) < IN_SYNC_MS);
  let summary = `(${devices.length})`;
  if (playing.length) summary = `(${devices.length} · ${inSync.length} in sync)`;
  $("devicesSummary").textContent = summary;
}

/** Everything about this phone: status line, banners, settings. */
export function renderLocal({ engine, clock, calib, driftDismissedUntil }) {
  const status = engine.status();
  const state = engine.state;
  let text;
  switch (status) {
    case "syncing": text = "Syncing clock…"; break;
    case "idle": text = "Nothing playing yet."; break;
    case "error": text = `❌ ${engine.error}`; break;
    case "background": text = "In the background."; break;
    case "needs_tap": text = "Waiting for a tap to start sound here."; break;
    case "paused": text = `⏸ Paused at ${formatTime(state.pause_offset)}`; break;
    case "starting": text = "⏳ Starting together…"; break;
    case "buffering": text = "Buffering…"; break;
    case "playing":
      if (engine.driftMs == null) text = "🎵 Playing · checking sync…";
      else if (Math.abs(engine.driftMs) < IN_SYNC_MS) text = `🎵 In sync (${formatDrift(engine.driftMs)})`;
      else text = `🎵 Playing · ${Math.round(Math.abs(engine.driftMs))} ms ${engine.driftMs > 0 ? "ahead" : "behind"}`;
      break;
    default: text = status;
  }
  if (clock.synced && clock.rttMs != null) text += ` · ping ${Math.round(clock.rttMs)} ms`;
  $("syncStatus").textContent = text;

  const unlock = engine.needsUnlock;
  $("tapBanner").classList.toggle("hidden", !engine.needsTap && !unlock);
  $("tapBannerText").textContent = unlock
    ? "Tap once so this phone can play sound when Play is pressed."
    : engine.tapReason === "stopped"
      ? "Playback stopped on this phone."
      : "This browser needs a tap before it plays sound.";
  $("tapBannerBtn").textContent = unlock ? "🔊 Allow sound" : "▶ Start here";
  $("videoWrap").classList.toggle("tap-through", engine.needsTap);

  const showDrift = engine.outOfSync && !engine.needsTap && performance.now() > driftDismissedUntil;
  $("driftBanner").classList.toggle("hidden", !showDrift);
  if (showDrift) {
    $("driftBannerText").textContent =
      `⚠️ ${(Math.abs(engine.driftMs) / 1000).toFixed(2)} s ${engine.driftMs > 0 ? "ahead of" : "behind"} the room`;
  }

  $("nudgeLabel").textContent = `${calib.nudgeMs > 0 ? "+" : ""}${calib.nudgeMs} ms`;
  $("phoneSummary").textContent = calib.nudgeMs ? `(offset ${calib.nudgeMs > 0 ? "+" : ""}${calib.nudgeMs} ms)` : "";
  $("learnedText").textContent =
    `Learned start-up delay: ${calib.resumeLatency} ms (after a seek: ${calib.seekLatency} ms).` +
    (calib.trimWorks ? "" : " Lines up by restarting (speed nudges don't work on this phone).");
}

export function renderSeek({ engine, clock, player, seekingValue }) {
  const state = engine.state;
  const duration = state?.duration || (state?.video_id && player.ready ? player.duration() : 0) || 0;
  const bar = $("seekBar");
  bar.max = String(duration);
  bar.disabled = !state?.video_id || !(duration > 0);
  $("durTime").textContent = formatTime(duration);

  let pos = 0;
  if (seekingValue != null) pos = seekingValue;
  else if (state?.video_id && (!state.is_playing || clock.synced)) pos = engine.expectedPos();
  if (duration > 0) pos = Math.min(pos, duration);
  if (seekingValue == null) bar.value = String(pos);
  $("curTime").textContent = formatTime(pos);
}
