// Wires the pieces together: join screen, connection, clock, player, sync, UI.

import { Calibration } from "./calibration.js";
import { ClockSync } from "./clock.js";
import { Connection } from "./connection.js";
import { YouTubePlayer, playerErrorText } from "./player.js";
import { SyncEngine } from "./sync.js";
import { renderConnection, renderDevices, renderLocal, renderRoomState, renderSeek, toast } from "./ui.js";
import {
  $, ROOM_CODE_RE, defaultDeviceName, randomId, randomRoomCode, store, tabStore,
} from "./util.js";
import { keepScreenOn, wakeLockSupported } from "./wakelock.js";

const roomFromPath = (location.pathname.match(/^\/r\/([A-Za-z0-9]{3,12})\/?$/) || [])[1]?.toUpperCase();

// ---------- join screen ----------

function initJoinScreen() {
  $("roomInput").value = roomFromPath || randomRoomCode();
  $("nameInput").value = store.get("sinc.name") || defaultDeviceName();
  if (roomFromPath) $("joinBtn").textContent = `Join room ${roomFromPath}`;

  $("newCodeBtn").addEventListener("click", () => {
    $("roomInput").value = randomRoomCode();
    $("joinBtn").textContent = "Join room";
  });
  $("joinBtn").addEventListener("click", join);
  for (const id of ["roomInput", "nameInput"]) {
    $(id).addEventListener("keydown", (e) => {
      if (e.key === "Enter") join();
    });
  }
}

function join() {
  const code = $("roomInput").value.trim().toUpperCase();
  if (!ROOM_CODE_RE.test(code)) {
    toast("Room codes are 3 to 12 letters or numbers.", "error");
    return;
  }
  const name = $("nameInput").value.trim().slice(0, 40) || defaultDeviceName();
  store.set("sinc.name", name);
  history.replaceState(null, "", `/r/${code}`); // reloading or sharing the URL rejoins
  keepScreenOn(); // needs this tap

  $("joinSection").classList.add("hidden");
  $("roomSection").classList.remove("hidden");
  $("roomHeader").classList.remove("hidden");
  $("roomChip").textContent = code;
  document.title = `${code} · SyncSpeaker`;
  startRoom(code, name);
}

// ---------- room ----------

function deviceId() {
  // Per tab, so two tabs in one browser count as two devices, but a reload keeps it.
  let id = tabStore.get("sinc.deviceId");
  if (!id) {
    id = randomId(16);
    tabStore.set("sinc.deviceId", id);
  }
  return id;
}

function startRoom(code, initialName) {
  let myId = null;
  let name = initialName;
  let state = null;
  let devices = [];
  let seekingValue = null; // set while the seek bar is being dragged
  let seekSentAt = 0;
  let driftDismissedUntil = 0;

  const calib = new Calibration();
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  const conn = new Connection(`${scheme}://${location.host}/ws/${code}`, {
    onOpen() {
      clock.reset();
      conn.send({ type: "hello", device_id: deviceId(), name });
      clock.start();
      render();
    },
    onClose() {
      clock.stop();
      render();
    },
    onMessage: handleMessage,
    onStatus: renderConnection,
  });
  const clock = new ClockSync((msg) => conn.send(msg));
  const player = new YouTubePlayer("ytPlayer", {
    onReady: () => engine.onPlayerReady(),
    onStateChange: (st) => engine.onPlayerState(st),
    onError: (code) => engine.onPlayerError(playerErrorText(code)),
  });
  const engine = new SyncEngine({ clock, player, calib, send: (msg) => conn.send(msg), onChange: render });
  clock.onSynced = () => {
    engine.log("clock", { offset: clock.offsetMs, rtt: clock.rttMs, synced_now: true });
    engine.onClockSynced();
  };
  engine.log("device", {
    ua: navigator.userAgent.slice(0, 300),
    secure: window.isSecureContext,
    nudge: calib.nudgeMs,
    resume_latency: calib.resumeLatency,
    seek_latency: calib.seekLatency,
    trim_model: JSON.stringify(calib.trimModel),
    trim_works: calib.trimWorks,
  });
  window.sinc = { engine, player, clock, calib, conn }; // for poking around in the console

  function render() {
    renderLocal({ engine, clock, calib, driftDismissedUntil });
  }

  function handleMessage(msg) {
    switch (msg.type) {
      case "pong":
        clock.handlePong(msg);
        break;
      case "welcome":
        myId = msg.client_id;
        break;
      case "state":
        state = msg;
        if (seekingValue != null && performance.now() - seekSentAt < 5000) seekingValue = null;
        renderRoomState(state);
        engine.setState(state);
        break;
      case "devices":
        devices = msg.devices;
        renderDevices(devices, myId);
        break;
      case "error":
        toast(msg.message, "error");
        break;
    }
  }

  // Tell the room how this phone is doing, for the device list.
  function sendReport() {
    const round = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v));
    const status = engine.status();
    conn.send({
      type: "report",
      status,
      drift_ms: status === "playing" ? round(Math.max(-600000, Math.min(600000, engine.driftMs ?? NaN))) : null,
      rtt_ms: clock.synced ? round(clock.rttMs) : null,
      start_latency_ms: calib.resumeLatency,
      nudge_ms: calib.nudgeMs,
    });
  }

  // ---------- controls ----------

  const send = (msg) => {
    if (!conn.send(msg)) toast("Not connected right now. Trying again…", "error");
  };

  $("playPauseBtn").addEventListener("click", () => {
    if (!state?.video_id) return;
    send(state.is_playing ? { type: "pause" } : { type: "play" });
  });
  $("nextBtn").addEventListener("click", () => send({ type: "next" }));

  function submitLink(type) {
    const url = $("urlInput").value.trim();
    if (!url) {
      toast("Paste a YouTube link first.");
      $("urlInput").focus();
      return;
    }
    send({ type, url });
    $("urlInput").value = "";
  }
  $("playNowBtn").addEventListener("click", () => submitLink("load"));
  $("queueBtn").addEventListener("click", () => submitLink("queue_add"));
  $("addForm").addEventListener("submit", (e) => {
    e.preventDefault();
    submitLink(state?.video_id ? "queue_add" : "load"); // Enter: queue if something is on
  });

  $("queueList").addEventListener("click", (e) => {
    const button = e.target.closest("button[data-action]");
    const item = button?.closest("li[data-id]");
    if (!item) return;
    send({ type: button.dataset.action === "play" ? "queue_play" : "queue_remove", item_id: item.dataset.id });
  });

  const seekBar = $("seekBar");
  seekBar.addEventListener("input", () => {
    seekingValue = Number(seekBar.value);
    renderSeek({ engine, clock, player, seekingValue });
  });
  seekBar.addEventListener("change", () => {
    send({ type: "seek", position: Number(seekBar.value) });
    seekSentAt = performance.now();
    // Keep showing the chosen spot until the room confirms it (or gives up).
    setTimeout(() => {
      if (performance.now() - seekSentAt >= 1900) seekingValue = null;
    }, 2000);
  });

  const resync = () => {
    driftDismissedUntil = 0;
    engine.resync();
    render();
  };
  $("tapBannerBtn").addEventListener("click", () => {
    // Both must play inside the tap itself.
    if (engine.needsTap) engine.startFromTap();
    else engine.unlockSound();
    render();
  });
  $("driftResyncBtn").addEventListener("click", resync);
  $("resyncBtn").addEventListener("click", () => {
    if (!state?.is_playing) toast("Nothing is playing right now.");
    resync();
  });
  $("driftDismissBtn").addEventListener("click", () => {
    driftDismissedUntil = performance.now() + 30000;
    render();
  });

  $("earlierBtn").addEventListener("click", () => {
    calib.setNudge(calib.nudgeMs - 10);
    engine.offsetChanged();
    render();
  });
  $("laterBtn").addEventListener("click", () => {
    calib.setNudge(calib.nudgeMs + 10);
    engine.offsetChanged();
    render();
  });
  $("autoResyncToggle").checked = calib.autoResync;
  $("autoResyncToggle").addEventListener("change", (e) => calib.setAutoResync(e.target.checked));
  $("resetLearnedBtn").addEventListener("click", () => {
    calib.resetLearned();
    render();
    toast("Start-up delay reset. It is learned again over the next few starts.");
  });

  $("phoneName").value = name;
  $("phoneName").addEventListener("change", () => {
    const value = $("phoneName").value.trim().slice(0, 40);
    if (!value) {
      $("phoneName").value = name;
      return;
    }
    name = value;
    store.set("sinc.name", name);
    send({ type: "rename", name });
  });

  // ---------- invite ----------

  $("inviteBtn").addEventListener("click", async () => {
    const panel = $("invitePanel");
    panel.classList.toggle("hidden");
    if (panel.classList.contains("hidden") || $("inviteLink").value) return;
    $("inviteQr").src = `/r/${code}/qr.svg`;
    try {
      const info = await (await fetch(`/r/${code}/invite`)).json();
      $("inviteLink").value = info.url;
    } catch {
      $("inviteLink").value = location.href;
    }
    if (navigator.share) $("shareLinkBtn").classList.remove("hidden");
  });
  $("copyLinkBtn").addEventListener("click", async () => {
    const link = $("inviteLink");
    try {
      await navigator.clipboard.writeText(link.value); // HTTPS only
    } catch {
      link.select();
      document.execCommand("copy");
    }
    toast("Link copied.");
  });
  $("shareLinkBtn").addEventListener("click", () => {
    navigator.share({ title: `SyncSpeaker room ${code}`, url: $("inviteLink").value }).catch(() => {});
  });

  // ---------- connection and lifecycle ----------

  $("connStatus").addEventListener("click", () => conn.reconnectNow());

  if (!wakeLockSupported()) $("wakeHint").classList.remove("hidden");
  $("wakeHintClose").addEventListener("click", () => $("wakeHint").classList.add("hidden"));

  document.addEventListener("visibilitychange", () => {
    engine.log("visibility", { visible: document.visibilityState === "visible" });
    if (document.visibilityState !== "visible") return;
    if (conn.isOpen) {
      // The phone may have slept: its clock offset can't be trusted any more.
      clock.reset();
      clock.burst();
    } else {
      conn.reconnectNow();
    }
    sendReport();
  });
  window.addEventListener("online", () => conn.reconnectNow());

  setInterval(() => engine.tick(), 500);
  setInterval(() => renderSeek({ engine, clock, player, seekingValue }), 250);
  setInterval(sendReport, 2000);
  // Timing events for the server's sync log (only kept if it runs with --log).
  setInterval(() => {
    if (conn.isOpen && engine.diag.length) conn.send({ type: "diag", events: engine.diag.splice(0, 100) });
  }, 1000);
  setInterval(() => {
    if (clock.synced) engine.log("clock", { offset: clock.offsetMs, rtt: clock.rttMs });
  }, 10000);

  conn.connect();
  player.init().catch((err) => {
    engine.onPlayerError(err.message);
    toast(err.message, "error");
  });
  render();
}

initJoinScreen();
