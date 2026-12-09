// Per-phone timing settings, saved in this browser.
//
// - nudgeMs: set by hand. For delay the player can't see, such as a Bluetooth
//   speaker. Negative plays earlier.
// - resumeLatency: learned. How long this phone takes from "play" to the video
//   actually moving, when it starts from where it is paused (the usual Play).
// - seekLatency: learned. The same, right after moving to a new spot (seek,
//   joining late, a restart). On an iPhone this is far longer: about 0.7 s,
//   against 0.27 s for a plain resume.
// - trimModel: learned from this phone's last few speed nudges. A nudge of
//   t ms moves the player by about s * t ms, minus a fixed c ms. On a Mac
//   s = 0.25 and c = 20; on an Android phone s = 0.20 and c = 4, so the same
//   nudge lands differently on each.
// - trimWorks: whether speed nudges can be used here at all. On an iPhone
//   every speed change stalls the player for about half a second, so they are
//   off there; anywhere else a nudge that goes that wrong turns them off too.
//
// After each start we measure how far off it ended up and move part of the
// way toward the value that would have been right.

import { clamp, isIOS, store } from "./util.js";

const KEYS = {
  nudge: "sinc.nudgeMs",
  resume: "sinc.latency.resume",
  seek: "sinc.latency.afterSeek",
  trimHistory: "sinc.trimHistory",
  trimWorks: "sinc.trimWorks",
  auto: "sinc.autoResync",
};
const OLD_KEYS = ["sinc.latency.play", "sinc.latency.cold", "sinc.latency.seek", "sinc.latency.start", "sinc.trimCost"];
// Measured: a Mac resumes in ~60-80 ms; an iPhone in ~270 ms, or ~800 ms right after a seek.
const DEFAULTS = isIOS() ? { resume: 270, seek: 800 } : { resume: 60, seek: 80 };
const TRIM_PRIOR = { s: 0.25, c: 20 }; // what a nudge does in Chrome on a computer
const TRIM_HISTORY = 10; // nudges remembered for the fit
const TRIM_MIN_LEARN_MS = 90; // shorter nudges land too unevenly to learn from
const LEARN_RATE = 0.4; // move this share of the way toward each start's result
const MAX_STEP_MS = 150; // one odd start can't move the saved value far
const MAX_LATENCY_MS = 1500;

function parseHistory(text) {
  try {
    const list = JSON.parse(text);
    return Array.isArray(list)
      ? list.filter((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)).slice(-TRIM_HISTORY)
      : [];
  } catch {
    return [];
  }
}

/**
 * Fit change = s * t - c (t: signed nudge length) to the remembered nudges, by
 * least squares. Two made-up nudges from TRIM_PRIOR keep the fit sensible
 * while there are only a few real ones.
 */
function fitTrim(history) {
  const points = [...history, [300, 300 * TRIM_PRIOR.s - TRIM_PRIOR.c], [-300, -300 * TRIM_PRIOR.s - TRIM_PRIOR.c]];
  const n = points.length;
  const mx = points.reduce((a, p) => a + p[0], 0) / n;
  const my = points.reduce((a, p) => a + p[1], 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (const [x, y] of points) {
    sxx += (x - mx) ** 2;
    sxy += (x - mx) * (y - my);
  }
  const s = clamp(sxy / sxx, 0.1, 0.4);
  const c = clamp(s * mx - my, -20, 60);
  return { s: Math.round(s * 1000) / 1000, c: Math.round(c * 10) / 10 };
}

function number(value, fallback) {
  const n = Number(value);
  return value !== null && value !== undefined && Number.isFinite(n) ? n : fallback;
}

export class Calibration {
  constructor() {
    this.nudgeMs = number(store.get(KEYS.nudge), 0);
    const saved = (key) => store.get(key) ?? null;
    this.resumeLatency = number(saved(KEYS.resume), DEFAULTS.resume);
    this.seekLatency = number(saved(KEYS.seek), DEFAULTS.seek);
    this.trimHistory = parseHistory(saved(KEYS.trimHistory));
    this.trimModel = fitTrim(this.trimHistory);
    this.trimWorks = (store.get(KEYS.trimWorks) ?? (isIOS() ? "0" : "1")) === "1";
    this.autoResync = store.get(KEYS.auto) === "1";
    // Until a kind has been measured once, its first result is taken as is.
    this.measured = { resume: saved(KEYS.resume) !== null, seek: saved(KEYS.seek) !== null };
    // The old single learned value mixed both kinds of start, so it is dropped.
    for (const key of OLD_KEYS) store.remove(key);
  }

  setNudge(ms) {
    this.nudgeMs = clamp(Math.round(ms), -2000, 2000);
    store.set(KEYS.nudge, this.nudgeMs);
  }

  setAutoResync(on) {
    this.autoResync = Boolean(on);
    store.set(KEYS.auto, on ? "1" : "0");
  }

  latency(kind) {
    return kind === "seek" ? this.seekLatency : this.resumeLatency;
  }

  /** Learn from a start of `kind` ("resume" or "seek") whose result says the delay was really `estimateMs`. */
  learn(kind, estimateMs) {
    if (!Number.isFinite(estimateMs) || (kind !== "resume" && kind !== "seek")) return false;
    const current = this.latency(kind);
    const next = this.measured[kind]
      ? current + clamp(LEARN_RATE * (estimateMs - current), -MAX_STEP_MS, MAX_STEP_MS)
      : estimateMs;
    const value = Math.round(clamp(next, 0, MAX_LATENCY_MS));
    this.measured[kind] = true;
    if (kind === "seek") this.seekLatency = value;
    else this.resumeLatency = value;
    store.set(KEYS[kind], value);
    return true;
  }

  /**
   * Remember what a nudge did: `signedMs` is its length (+ for 1.25x, - for
   * 0.75x) and `changeMs` how far it moved the player against the room.
   */
  recordTrim(signedMs, changeMs) {
    if (!Number.isFinite(signedMs) || !Number.isFinite(changeMs) || Math.abs(signedMs) < TRIM_MIN_LEARN_MS) return;
    this.trimHistory.push([Math.round(signedMs), Math.round(changeMs * 10) / 10]);
    if (this.trimHistory.length > TRIM_HISTORY) this.trimHistory.shift();
    store.set(KEYS.trimHistory, JSON.stringify(this.trimHistory));
    this.trimModel = fitTrim(this.trimHistory);
  }

  /** A nudge went badly wrong here: line this phone up by restarting instead, from now on. */
  disableTrim() {
    this.trimWorks = false;
    store.set(KEYS.trimWorks, "0");
  }

  resetLearned() {
    this.resumeLatency = DEFAULTS.resume;
    this.seekLatency = DEFAULTS.seek;
    this.trimHistory = [];
    this.trimModel = fitTrim([]);
    this.trimWorks = !isIOS();
    this.measured = { resume: false, seek: false };
    for (const key of [KEYS.resume, KEYS.seek, KEYS.trimHistory, KEYS.trimWorks]) store.remove(key);
  }
}
