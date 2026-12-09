// Turns the room's shared timeline into commands for this phone's player.
//
// The server says: "play `pause_offset` seconds into the video, starting at
// server time `start_server_time`". With the clock offset we know when that
// is on this phone.
//
// Every start works the same way, because it is the only way that is precise:
//   1. get the player paused at the start spot with the video buffered,
//   2. press play a learned ~60 ms before the start moment,
//   3. about a second later, measure how far off it ended up; if more than
//      40 ms, do it again (at most twice per command).
// Player events are only information: nothing this phone's player does on its
// own changes the room.

import { PS } from "./player.js";
import { median } from "./util.js";

const START_MARGIN_MS = 300; // between the final (paused) seek and pressing play
const COLD_EXTRA_MS = 700; // added delay guess when the video couldn't be buffered first
const SETTLE_WAIT_MS = 900; // let a start run before measuring it
const SETTLE_SAMPLES = 5;
const SETTLE_GAP_MS = 120;
const SETTLE_THRESHOLD_MS = 45; // a start further off than this is lined up again
const BIG_MISS_MS = 120; // a miss this big means the learned delay is wrong, not bad luck
const MAX_CORRECTIONS = 2; // per room command, so it can never loop
const REALIGN_AFTER_STALL_GAP_MS = 15000;
const DRIFT_WARN_MS = 150; // show the out-of-sync banner above this
const DRIFT_WINDOW = 5;
const BANNER_TICKS = 2; // out of sync this many ticks in a row (500 ms each) before warning
const AUTO_RESYNC_TICKS = 6;
const AUTOPLAY_CHECK_MS = 1500;
const ENDED_RESEND_MS = 2000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function playbackKey(s) {
  return [s.item_id, s.video_id, s.is_playing, s.start_server_time, s.pause_offset].join("|");
}

export class SyncEngine {
  constructor({ clock, player, calib, send, onChange }) {
    this.clock = clock;
    this.player = player;
    this.calib = calib;
    this.send = send;
    this.onChange = onChange;

    this.state = null;
    this.appliedKey = null;

    this.startGen = 0; // bumped to cancel a start in progress
    this.starting = false; // preparing, or waiting for the moment to press play
    this.startTimer = null;
    this.autoplayTimer = null;
    this.settling = false;
    this.correctionsLeft = MAX_CORRECTIONS;

    this.lastStartAt = -Infinity; // performance.now() of our last play command
    this.lastStartWarm = false;
    this.lastLatencyUsed = null; // start-up delay the last warm start allowed for
    this.retryLatency = null; // what the last start's result says it should have been
    this.lastRealignAt = -Infinity;
    this.playedSinceStart = false;
    this.bufferedSinceStart = false;
    this.stalled = false;

    this.samples = [];
    this.driftMs = null;
    this.outOfSyncTicks = 0;
    this.strayTicks = 0;

    this.needsTap = false;
    this.tapReason = "blocked"; // "blocked" (autoplay) or "stopped" (paused by the phone)
    this.error = null;
    this.endedSentFor = null;
    this.endedSentAt = -Infinity;
    this.playedItem = null; // the room item this player last actually played
    this.metaSentFor = null;
  }

  get outOfSync() {
    return this.outOfSyncTicks >= BANNER_TICKS;
  }

  /** Where the room is at server time `now`, in seconds, including this phone's offset. */
  expectedPos(now = this.clock.serverNow()) {
    const s = this.state;
    if (!s) return 0;
    if (!s.is_playing) return s.pause_offset;
    return Math.max(0, s.pause_offset + (now - s.start_server_time - this.calib.nudgeMs) / 1000);
  }

  measureDrift() {
    return (this.player.currentTime() - this.expectedPos()) * 1000;
  }

  status() {
    const s = this.state;
    if (!this.clock.synced) return "syncing";
    if (this.error) return "error";
    if (!s?.video_id) return "idle";
    if (document.hidden) return "background";
    if (this.needsTap) return "needs_tap";
    if (!s.is_playing) return "paused";
    if (this.starting) return "starting";
    const st = this.player.state();
    if (st === PS.PLAYING) return "playing";
    if (st === PS.BUFFERING) return "buffering";
    return "starting";
  }

  // ---------- inputs ----------

  setState(state) {
    this.state = state;
    this.apply();
    this.emit();
  }

  onPlayerReady() {
    this.apply();
    this.emit();
  }

  onClockSynced() {
    this.apply();
    // Back from the background or a reconnect while the room kept playing: rejoin.
    const s = this.state;
    const justStarted = performance.now() - this.lastStartAt < 1500;
    if (s?.is_playing && !this.starting && !justStarted && !this.isRunning()) this.syncStart();
    this.emit();
  }

  onPlayerState(st) {
    if (this.player.priming) {
      if (st === PS.PLAYING) this.reportMeta();
      return; // muted pre-buffering, not real playback
    }
    const now = performance.now();
    if (st === PS.PLAYING) {
      this.playedSinceStart = true;
      if (this.player.videoId === this.state?.video_id) this.playedItem = this.state.item_id;
      this.strayTicks = 0;
      this.error = null;
      this.reportMeta();
      const playing = this.state?.is_playing;
      if (this.needsTap) {
        const ours = now - this.lastStartAt < 1000;
        this.setNeedsTap(false);
        if (!ours && playing) {
          // Started by a tap on the video itself, from wherever it was: line it up.
          this.lastStartAt = now;
          this.lastStartWarm = false;
          this.correctionsLeft = MAX_CORRECTIONS;
          this.settleAfterStart();
        }
      } else if (this.stalled && playing && !this.starting && !this.settling &&
                 now - this.lastStartAt > 3000 && now - this.lastRealignAt > REALIGN_AFTER_STALL_GAP_MS) {
        // It stalled to buffer mid-song, so it is now behind by the stall: line it up once.
        this.lastRealignAt = now;
        this.lastStartWarm = false;
        this.correctionsLeft = Math.max(this.correctionsLeft, 1);
        this.settleAfterStart();
      }
      this.stalled = false;
    } else if (st === PS.BUFFERING) {
      if (this.playedSinceStart) {
        this.bufferedSinceStart = true;
        this.stalled = true;
      }
      this.samples = [];
    } else if (st === PS.CUED) {
      this.reportMeta();
    } else if (st === PS.ENDED) {
      this.reportEnded();
    }
    this.emit();
  }

  onPlayerError(message) {
    this.error = message;
    this.emit();
  }

  // ---------- applying the room state ----------

  apply() {
    const s = this.state;
    if (!s || !this.player.ready || !this.clock.synced) return;
    const key = playbackKey(s);
    if (key === this.appliedKey) return;
    this.appliedKey = key;

    this.cancelStart();
    this.resetDrift();
    this.setNeedsTap(false);
    this.endedSentFor = null;
    this.correctionsLeft = MAX_CORRECTIONS;

    if (!s.video_id) {
      if (this.player.videoId) this.player.stop();
      return;
    }
    if (this.player.videoId !== s.video_id) this.error = null;
    if (!s.is_playing) {
      // Wait at the pause spot, already buffered, so the next Play starts precisely.
      this.player.prepare(s.video_id, s.pause_offset);
      return;
    }
    this.syncStart();
  }

  cancelStart() {
    this.startGen += 1;
    clearTimeout(this.startTimer);
    clearTimeout(this.autoplayTimer);
    this.startTimer = this.autoplayTimer = null;
    this.starting = false;
  }

  /** Start (or restart) playback lined up with the room. Also what "Re-sync" does. */
  async syncStart() {
    const s = this.state;
    if (!s?.video_id || !s.is_playing || !this.player.ready || !this.clock.synced) return;
    this.cancelStart();
    const gen = this.startGen;
    this.starting = true;
    this.emit();

    // 1. Paused and buffered near where it will start.
    const roomStart = s.start_server_time + this.calib.nudgeMs;
    const guess = Math.max(roomStart, this.clock.serverNow() + 1000);
    const prep = await this.player.prepare(s.video_id, this.expectedPos(guess));
    if (gen !== this.startGen) return;
    if (!prep) {
      this.starting = false;
      return;
    }

    // 2. Start at the room's start moment, or as soon as possible if that has passed.
    //    A retry uses the delay the previous start actually showed, in full.
    const warmLatency = this.retryLatency ?? this.calib.startLatency;
    this.retryLatency = null;
    const latency = warmLatency + (prep.warm ? 0 : COLD_EXTRA_MS);
    const startAt = Math.max(roomStart, this.clock.serverNow() + START_MARGIN_MS + latency);
    this.player.seekPaused(this.expectedPos(startAt));

    // 3. Press play just early enough to cover this phone's start-up delay.
    this.fireAt(startAt - latency, gen, () => {
      this.starting = false;
      this.lastLatencyUsed = prep.warm ? warmLatency : null;
      this.begin(prep.warm, () => this.player.play());
    });
    this.emit();
  }

  /** Run `fn` at server time `when`: a timer gets close, a short spin does the rest. */
  fireAt(when, gen, fn) {
    const run = () => {
      this.startTimer = null;
      if (gen !== this.startGen) return;
      const spinUntil = performance.now() + 50;
      while (this.clock.serverNow() < when && performance.now() < spinUntil) {
        /* wait out the last few ms */
      }
      fn();
    };
    this.startTimer = setTimeout(run, Math.max(0, when - this.clock.serverNow() - 15));
  }

  /** Re-sync button: start again lined up with the room. */
  resync() {
    this.correctionsLeft = MAX_CORRECTIONS;
    this.syncStart();
  }

  /**
   * "Start here" button. Phones only allow sound right inside a tap, so play
   * immediately (roughly in place), then line it up precisely a moment later.
   */
  startFromTap() {
    const s = this.state;
    if (!s?.is_playing || !this.player.ready || !this.clock.synced) return;
    this.cancelStart();
    this.correctionsLeft = MAX_CORRECTIONS;
    this.begin(false, () => this.player.seekAndPlay(this.expectedPos() + 0.3));
  }

  begin(warm, action) {
    this.lastStartAt = performance.now();
    this.lastStartWarm = warm;
    this.playedSinceStart = false;
    this.bufferedSinceStart = false;
    this.stalled = false;
    this.resetDrift();
    this.setNeedsTap(false);
    action();

    const gen = this.startGen;
    clearTimeout(this.autoplayTimer);
    this.autoplayTimer = setTimeout(() => {
      this.autoplayTimer = null;
      if (gen !== this.startGen || !this.state?.is_playing) return;
      if (!this.isRunning()) this.setNeedsTap(true, "blocked");
      this.emit();
    }, AUTOPLAY_CHECK_MS);

    this.settleAfterStart();
    this.emit();
  }

  /** Measure how well the last start went; learn from it, and line it up again if needed. */
  async settleAfterStart() {
    const gen = this.startGen;
    const alive = () => gen === this.startGen && this.state?.is_playing;
    this.settling = true;
    try {
      const giveUpAt = performance.now() + 5000;
      while (this.player.state() !== PS.PLAYING) {
        if (!alive() || performance.now() > giveUpAt) return;
        await sleep(50);
      }
      await sleep(SETTLE_WAIT_MS);
      const samples = [];
      for (let i = 0; i < SETTLE_SAMPLES; i++) {
        if (!alive() || this.player.state() !== PS.PLAYING) return;
        samples.push(this.measureDrift());
        await sleep(SETTLE_GAP_MS);
      }
      if (!alive()) return;

      const drift = median(samples);
      this.driftMs = drift;
      const measured = this.lastStartWarm && !this.bufferedSinceStart && this.lastLatencyUsed != null;
      // Ended up ahead (drift > 0) means play was pressed too early: the delay is shorter.
      const actualLatency = measured ? this.lastLatencyUsed - drift : null;
      if (measured) this.calib.learn(actualLatency); // the saved value moves partway
      if (Math.abs(drift) > SETTLE_THRESHOLD_MS && this.correctionsLeft > 0) {
        this.correctionsLeft -= 1;
        // Small misses are random: retry with the learned delay. Big ones mean it's
        // wrong for this phone: retry with what this start actually showed.
        if (measured && Math.abs(drift) > BIG_MISS_MS) {
          this.retryLatency = Math.min(600, Math.max(0, actualLatency));
        }
        this.syncStart(); // the video is buffered now, so this start is the precise kind
      }
    } finally {
      this.settling = false;
      this.emit();
    }
  }

  // ---------- watching playback (every 500 ms) ----------

  tick() {
    const s = this.state;
    if (!s?.video_id || !this.player.ready || !this.clock.synced || this.player.priming) return;
    const st = this.player.state();
    const sinceStart = performance.now() - this.lastStartAt;

    if (!s.is_playing) {
      // Safety net: nothing should play here while the room is paused.
      if (st === PS.PLAYING && sinceStart > 1500 && ++this.strayTicks >= 2) {
        this.player.pause();
        this.strayTicks = 0;
      }
      return;
    }
    if (this.starting) return;

    if (st === PS.ENDED) {
      if (performance.now() - this.endedSentAt > ENDED_RESEND_MS) this.endedSentFor = null;
      this.reportEnded();
      return;
    }

    if (st !== PS.PLAYING) {
      this.samples = [];
      if (st === PS.BUFFERING || this.needsTap) return;
      // Paused or never started while the room plays: autoplay was blocked,
      // or the phone stopped it (a call, headphones unplugged, backgrounded).
      if (sinceStart > 2500 && ++this.strayTicks >= 2) {
        this.setNeedsTap(true, st === PS.PAUSED ? "stopped" : "blocked");
        this.emit();
      }
      return;
    }
    this.strayTicks = 0;
    if (this.settling) return; // the settle step is measuring this start

    this.samples.push(this.measureDrift());
    if (this.samples.length > DRIFT_WINDOW) this.samples.shift();
    if (this.samples.length < 3) return;
    this.driftMs = median(this.samples);

    if (Math.abs(this.driftMs) > DRIFT_WARN_MS) {
      this.outOfSyncTicks += 1;
      if (this.calib.autoResync && this.outOfSyncTicks >= AUTO_RESYNC_TICKS) {
        this.resync();
        return;
      }
    } else {
      this.outOfSyncTicks = 0;
    }
    this.emit();
  }

  // ---------- helpers ----------

  isRunning() {
    const st = this.player.state();
    return !this.player.priming && (st === PS.PLAYING || st === PS.BUFFERING);
  }

  resetDrift() {
    this.samples = [];
    this.driftMs = null;
    this.outOfSyncTicks = 0;
    this.strayTicks = 0;
  }

  setNeedsTap(on, reason = "blocked") {
    this.needsTap = on;
    if (on) this.tapReason = reason;
  }

  reportEnded() {
    const s = this.state;
    if (!s?.item_id || !s.is_playing || this.endedSentFor === s.item_id) return;
    // The ENDED state can still be from the previous track while the next one loads.
    if (this.playedItem !== s.item_id || this.player.videoId !== s.video_id) return;
    this.endedSentFor = s.item_id;
    this.endedSentAt = performance.now();
    this.send({ type: "ended", item_id: s.item_id });
  }

  reportMeta() {
    const s = this.state;
    if (!s?.video_id || (s.duration && s.title) || this.metaSentFor === s.item_id) return;
    const data = this.player.videoData();
    if (data.video_id && data.video_id !== s.video_id) return; // still showing the old video
    const duration = this.player.duration();
    if (!(duration > 0)) return;
    this.metaSentFor = s.item_id;
    this.send({
      type: "meta",
      video_id: s.video_id,
      duration,
      title: data.title ? String(data.title).slice(0, 200) : null,
    });
  }

  emit() {
    this.onChange?.();
  }
}
