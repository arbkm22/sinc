// Turns the room's shared timeline into commands for this phone's player.
//
// The server says: "play `pause_offset` seconds into the video, starting at
// server time `start_server_time`". With the clock offset we know when that
// is on this phone.
//
// Every start works the same way:
//   1. get the player paused at the start spot with the video buffered,
//   2. press play a learned moment before the start moment. There are two
//      learned delays: resuming from a pause, and starting right after a seek
//      (on an iPhone about 0.27 s and 0.7 s),
//   3. about a second later, measure how far off it ended up. A small gap is
//      closed by playing at 1.25x or 0.75x for a fraction of a second: that is
//      precise to a few ms and never stops the sound. Only a big gap (over
//      0.4 s) starts it again, because a restart lands differently each time.
// While playing, the same speed nudge keeps it lined up.
// Where speed changes don't work (an iPhone stalls for ~0.5 s on each one),
// a start more than 30 ms off is simply done again, up to three times.
// Player events are only information: nothing this phone's player does on its
// own changes the room.

import { PS } from "./player.js";
import { clearTimer, setTimer, sleep } from "./timer.js";
import { clamp, isIOS, median } from "./util.js";

const START_MARGIN_MS = 200; // between the final (paused) seek and pressing play
const LATE_PARKED_OK_MS = 300; // a parked phone this late still starts in place and catches up
const COLD_EXTRA_MS = 700; // added delay guess when the video couldn't be buffered first
const SETTLE_WAIT_MS = 900; // let a start run before measuring it
const SETTLE_SAMPLES = 5;
const SETTLE_GAP_MS = 120;
const ALIGN_OK_MS = 8; // this close counts as lined up (with speed nudges)
const RESTART_OK_MS = 30; // without speed nudges, restart a start further off than this
const BIG_MISS_MS = 120; // a restart this far off means the learned delay is wrong, not bad luck
const TRIM_BROKEN_MS = 120; // a nudge this far from its expected result: nudges don't work here
const TRIM_MAX_MS = 400; // gaps up to this are closed with a speed nudge; bigger ones restart
const TRIM_STEP = 0.25; // nudge at 1.25x or 0.75x
const TRIM_ROUNDS = 4; // nudge, measure, repeat at most this often
const TRIM_MIN_MS = 100; // shorter nudges do nothing on some phones (Android)
const OVERSHOOT_MIN_GAP_MS = 15; // a small gap a minimum nudge would overshoot is only worth it above this
const TRIM_SETTLE_MS = 500; // after a nudge, before measuring it
const DRIFT_ALIGN_MS = 15; // while playing, nudge when off by more than this...
const DRIFT_ALIGN_TICKS = 4; // ...for this many ticks in a row (500 ms each)
const MAX_CORRECTIONS = 3; // restarts per room command, so it can never loop
const REALIGN_AFTER_STALL_GAP_MS = 15000;
const DRIFT_WARN_MS = 150; // show the out-of-sync banner above this (when a nudge can't fix it)
const DRIFT_WINDOW = 5;
const BANNER_TICKS = 2; // out of sync this many ticks in a row before warning
const AUTO_RESYNC_TICKS = 6;
const AUTOPLAY_CHECK_MS = 1500;
const ENDED_RESEND_MS = 2000;

const MAX_DIAG = 300;
const r1 = (v) => (typeof v === "number" ? (Number.isFinite(v) ? Math.round(v * 10) / 10 : null) : v);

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
    this.lastStartKind = "resume"; // "resume" (from where it was paused) or "seek"
    this.trimming = false; // a speed nudge is running
    this.offsetPending = false; // the manual offset changed while busy
    this.alignTicks = 0;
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

    this.diag = []; // timing events for the server's sync log, sent in batches by main.js
    // iPhones only play sound after a tap on the page. One tap while waiting for
    // Play unlocks it, so the first Play doesn't get blocked.
    this.soundUnlocked = !isIOS();
  }

  /** Show "tap once to allow sound"? (iPhone, video ready and paused, not tapped yet.) */
  get needsUnlock() {
    const s = this.state;
    return !this.soundUnlocked && !this.needsTap && this.player.ready && !this.player.priming &&
      Boolean(s?.video_id) && !s.is_playing && this.player.videoId === s.video_id;
  }

  /**
   * The unlock tap: start playing with sound inside the tap (that is what
   * unlocks it), and once it really plays, go back to waiting at the pause spot.
   * The phone plays a short blip of the song.
   */
  async unlockSound() {
    const s = this.state;
    this.soundUnlocked = true;
    this.log("unlock");
    this.emit();
    if (!s?.video_id || s.is_playing) return;
    const gen = this.startGen;
    this.player.play();
    const giveUpAt = performance.now() + 3000;
    while (this.player.state() !== PS.PLAYING && performance.now() < giveUpAt) await sleep(30);
    if (gen !== this.startGen || this.state?.is_playing) return; // the room moved on meanwhile
    await this.player.prepare(s.video_id, s.pause_offset);
    this.emit();
  }

  /** Note a timing event for the sync log. `st` is when it happened, in server time. */
  log(ev, data = {}) {
    const event = { ev, st: r1(this.clock.synced ? this.clock.serverNow() : null) };
    for (const [k, v] of Object.entries(data)) event[k] = r1(v);
    this.diag.push(event);
    if (this.diag.length > MAX_DIAG) this.diag.shift();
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
    this.log("state", { s: st, priming: this.player.priming, pos: this.player.currentTime(),
                        since_fire: performance.now() - this.lastStartAt });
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
    this.log("apply", { playing: s.is_playing, start: s.start_server_time, offset: s.pause_offset,
                        lead: s.is_playing ? s.start_server_time - this.clock.serverNow() : null,
                        video: s.video_id, nudge: this.calib.nudgeMs });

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
      this.player.prepare(s.video_id, s.pause_offset).then(() => this.emit());
      return;
    }
    this.syncStart();
  }

  cancelStart() {
    this.startGen += 1;
    if (this.trimming) this.player.setRate(1);
    clearTimer(this.startTimer);
    clearTimer(this.autoplayTimer);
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

    const roomStart = s.start_server_time + this.calib.nudgeMs;
    // A restart after a bad seek-kind start uses the delay that start actually showed.
    const retryLatency = this.retryLatency;
    this.retryLatency = null;

    // Usual case for Play: a paused room keeps every phone parked, buffered, at
    // the pause spot, so it only has to press play just before the start moment.
    // If the message came too late for that, it still starts in place: it is
    // then a little behind, and a speed nudge closes that without a restart.
    const resumeLatency = this.calib.resumeLatency;
    const lead = roomStart - this.clock.serverNow();
    const parked = this.isParkedAt(s.video_id, this.expectedPos(roomStart));
    this.log("plan", { lead, latency: resumeLatency, parked, state: this.player.state(),
                       pos: this.player.currentTime(), want: this.expectedPos(roomStart),
                       can_trim: this.canTrim() });
    if (parked && retryLatency == null && resumeLatency - lead <= LATE_PARKED_OK_MS) {
      this.fireAt(roomStart - resumeLatency, gen, () => {
        this.starting = false;
        this.lastLatencyUsed = resumeLatency;
        this.lastStartKind = "resume";
        this.begin(true, () => this.player.play());
      });
      this.emit();
      return;
    }

    // 1. Get paused and buffered at (or near) where it will start.
    const seekLatency = retryLatency ?? this.calib.seekLatency;
    const onTime = lead > START_MARGIN_MS + seekLatency + 200;
    const guess = onTime ? roomStart : this.clock.serverNow() + 1000;
    const prep = await this.player.prepare(s.video_id, this.expectedPos(guess));
    if (gen !== this.startGen) return;
    if (!prep) {
      this.starting = false;
      return;
    }

    // 2. Start at the room's start moment or, if this phone got the message too
    //    late for that, a moment from now, at wherever the song will be by then.
    const latency = seekLatency + (prep.warm ? 0 : COLD_EXTRA_MS);
    const startAt = Math.max(roomStart, this.clock.serverNow() + START_MARGIN_MS + latency);
    const startPos = this.expectedPos(startAt);
    this.log("prepared", { warm: prep.warm, latency, late_by: startAt - roomStart, start_pos: startPos,
                           pos: this.player.currentTime(), state: this.player.state() });
    if (!this.isParkedAt(s.video_id, startPos)) this.player.seekPaused(startPos);

    // 3. Press play just early enough to cover this phone's start-up delay.
    this.fireAt(startAt - latency, gen, () => {
      this.starting = false;
      this.lastLatencyUsed = prep.warm ? latency : null;
      this.lastStartKind = "seek";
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
      this.log("fire", { late: this.clock.serverNow() - when, hidden: document.hidden });
      fn();
    };
    this.startTimer = setTimer(run, Math.max(0, when - this.clock.serverNow() - 15));
  }

  /** The manual offset changed: line up to it now, so its effect can be heard right away. */
  offsetChanged() {
    const s = this.state;
    if (!s?.is_playing || !this.isRunning()) return;
    if (this.starting || this.settling || this.trimming) {
      this.offsetPending = true; // applied when the current start or nudge is done
      return;
    }
    this.offsetPending = false;
    this.log("offset", { nudge: this.calib.nudgeMs });
    this.resetDrift();
    const drift = this.measureDrift();
    const gen = this.startGen;
    if (this.canTrim() && Math.abs(drift) <= TRIM_MAX_MS) {
      this.trim(drift, () => gen === this.startGen && this.state?.is_playing);
    } else if (Math.abs(drift) > RESTART_OK_MS) {
      this.resync();
    }
  }

  /** Re-sync button: start again lined up with the room. */
  resync() {
    this.log("resync");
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
    this.log("tap");
    this.soundUnlocked = true;
    this.cancelStart();
    this.correctionsLeft = MAX_CORRECTIONS;
    const ahead = this.calib.seekLatency / 1000; // where the song will be once it really starts
    this.begin(false, () => this.player.seekAndPlay(this.expectedPos() + ahead));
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
    clearTimer(this.autoplayTimer);
    this.autoplayTimer = setTimer(() => {
      this.autoplayTimer = null;
      if (gen !== this.startGen || !this.state?.is_playing) return;
      if (!this.isRunning()) this.setNeedsTap(true, "blocked");
      this.emit();
    }, AUTOPLAY_CHECK_MS);

    this.settleAfterStart();
    this.emit();
  }

  /** Measure how well the last start went; learn from it, and close any gap. */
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
      const m = await this.measureSteady(alive, SETTLE_SAMPLES, SETTLE_GAP_MS);
      if (!m) return;

      const drift = m.drift;
      this.driftMs = drift;
      const measured = this.lastStartWarm && !this.bufferedSinceStart && this.lastLatencyUsed != null;
      // Ended up ahead (drift > 0) means play was pressed too early: the delay is shorter.
      const actualLatency = measured ? this.lastLatencyUsed - drift : null;
      if (measured) this.calib.learn(this.lastStartKind, actualLatency); // the saved value moves partway
      this.log("settle", { drift, spread: m.spread, kind: this.lastStartKind, warm: this.lastStartWarm,
                           buffered: this.bufferedSinceStart, latency_used: this.lastLatencyUsed,
                           resume: this.calib.resumeLatency, seek: this.calib.seekLatency,
                           retries_left: this.correctionsLeft });

      const off = Math.abs(drift);
      if (off <= ALIGN_OK_MS) return;
      const canTrim = this.canTrim();
      if (canTrim && off <= TRIM_MAX_MS) {
        await this.trim(drift, alive);
      } else if ((canTrim || off > RESTART_OK_MS) && this.correctionsLeft > 0) {
        // Start again (the video is buffered now). A big miss after a seek means
        // the learned delay is off: the retry uses what this start showed, in full.
        this.correctionsLeft -= 1;
        if (measured && this.lastStartKind === "seek" && off > BIG_MISS_MS) {
          this.retryLatency = clamp(actualLatency, 0, 1500);
        }
        this.syncStart();
      }
    } finally {
      this.settling = false;
      if (this.offsetPending && !this.trimming) this.offsetChanged();
      this.emit();
    }
  }

  /**
   * Close a small gap without stopping the sound: play at 1.25x (to catch up)
   * or 0.75x (to fall back) for just long enough, then measure, and repeat.
   */
  async trim(drift, alive) {
    this.trimming = true;
    let overshot = false;
    let seenStep = null; // what the last nudge in this run actually did, per ms
    try {
      for (let round = 0; round < TRIM_ROUNDS; round++) {
        if (Math.abs(drift) <= ALIGN_OK_MS || Math.abs(drift) > TRIM_MAX_MS) return;
        // A nudge of t ms (+ for 1.25x, - for 0.75x) moves the player by about
        // s * t - c ms, as learned on this phone. Never shorter than TRIM_MIN_MS:
        // if that overshoots a small gap, the next round comes back.
        const { s: learnedStep, c: cost } = this.calib.trimModel;
        // Some phones (Android) respond a bit differently from one moment to the
        // next: within a run, trust what the previous nudge just showed.
        const step = seenStep ?? learnedStep;
        const need = -drift;
        let t = (need + cost) / step;
        if (Math.abs(t) < TRIM_MIN_MS) {
          // Even the shortest nudge overshoots this gap, so the next round has to
          // come back. Worth it once for a gap that matters; any more just bounces.
          if (overshot || Math.abs(drift) <= OVERSHOOT_MIN_GAP_MS) return;
          overshot = true;
          t = (need >= 0 ? 1 : -1) * TRIM_MIN_MS;
        }
        const rate = t > 0 ? 1 + TRIM_STEP : 1 - TRIM_STEP;
        const ms = Math.abs(t);
        const t0 = performance.now();
        this.player.setRate(rate);
        await sleep(ms);
        if (!alive()) return; // a new start already put the speed back
        this.player.setRate(1);
        const real = performance.now() - t0;

        await sleep(TRIM_SETTLE_MS);
        const m = await this.measureSteady(alive, 5, 80);
        if (!m) return;
        const signedReal = Math.sign(t) * real;
        const expected = drift + step * signedReal - cost;
        this.log("trim", { drift, rate, ms, real, step, cost, after: m.drift, expected });
        if (Math.abs(m.drift - expected) > TRIM_BROKEN_MS) {
          // The player stalled on the speed change: nudges don't work on this phone.
          this.calib.disableTrim();
          this.log("trim_broken", { error: m.drift - expected });
          this.correctionsLeft = Math.max(this.correctionsLeft, 1);
          this.syncStart();
          return;
        }
        this.calib.recordTrim(signedReal, m.drift - drift);
        if (Math.abs(signedReal) >= TRIM_MIN_MS) {
          const observed = (m.drift - drift + cost) / signedReal; // from change = s * t - c
          if (observed >= 0.1 && observed <= 0.5) seenStep = observed;
        }
        drift = m.drift;
        this.driftMs = drift;
        this.emit();
      }
    } finally {
      this.trimming = false;
      if (this.offsetPending && !this.settling) this.offsetChanged();
    }
  }

  /** Median drift over a few quick readings, or null if playback stopped meanwhile. */
  async measureSteady(alive, count, gapMs) {
    const samples = [];
    for (let i = 0; i < count; i++) {
      if (!alive() || this.player.state() !== PS.PLAYING) return null;
      samples.push(this.measureDrift());
      if (i < count - 1) await sleep(gapMs);
    }
    return { drift: median(samples), spread: Math.max(...samples) - Math.min(...samples) };
  }

  canTrim() {
    if (!this.calib.trimWorks) return false;
    const rates = this.player.rates();
    return rates.includes(1 + TRIM_STEP) && rates.includes(1 - TRIM_STEP);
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
    if (this.settling || this.trimming) return; // those are measuring and fixing it already

    this.samples.push(this.measureDrift());
    if (this.samples.length > DRIFT_WINDOW) this.samples.shift();
    if (this.samples.length < 3) return;
    this.driftMs = median(this.samples);
    const off = Math.abs(this.driftMs);
    const canTrim = this.canTrim();

    // A small gap (slow drift, or a start that missed): nudge the speed.
    if (off > DRIFT_ALIGN_MS && off <= TRIM_MAX_MS && canTrim) {
      if (++this.alignTicks >= DRIFT_ALIGN_TICKS) {
        const gen = this.startGen;
        const drift = this.driftMs;
        this.alignTicks = 0;
        this.samples = [];
        this.log("drift_trim", { drift });
        this.trim(drift, () => gen === this.startGen && this.state?.is_playing);
      }
    } else {
      this.alignTicks = 0;
    }

    // A big gap: warn, and re-sync if this phone is set to.
    if (off > DRIFT_WARN_MS && (off > TRIM_MAX_MS || !canTrim)) {
      if (this.outOfSyncTicks === 0) this.log("drift_warn", { drift: this.driftMs });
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

  /** Paused, buffered, at `pos` (within 20 ms) of `videoId`? */
  isParkedAt(videoId, pos) {
    const p = this.player;
    return !p.priming && p.videoId === videoId && p.state() === PS.PAUSED &&
      Math.abs(p.currentTime() - pos) < 0.02;
  }

  resetDrift() {
    this.samples = [];
    this.driftMs = null;
    this.outOfSyncTicks = 0;
    this.strayTicks = 0;
    this.alignTicks = 0;
  }

  setNeedsTap(on, reason = "blocked") {
    if (on && !this.needsTap) this.log("needs_tap", { reason });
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
