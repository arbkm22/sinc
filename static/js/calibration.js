// Per-phone timing settings, saved in this browser.
//
// - nudgeMs: set by hand. For delay the player can't see, such as a Bluetooth
//   speaker. Negative plays earlier.
// - startLatency: learned. How long this phone takes from "play" to the video
//   actually moving, when it starts from paused and buffered (every start is
//   that kind). After each start we measure how far off it ended up and move
//   part of the way toward the value that would have been right.

import { clamp, store } from "./util.js";

const KEYS = {
  nudge: "sinc.nudgeMs",
  start: "sinc.latency.start",
  auto: "sinc.autoResync",
};
const OLD_KEYS = ["sinc.latency.play", "sinc.latency.cold", "sinc.latency.seek"];
const DEFAULT_START_MS = 60;
const LEARN_RATE = 0.4; // move this share of the way toward each start's result
const MAX_STEP_MS = 100; // one odd start can't move the saved value far

function number(value, fallback) {
  const n = Number(value);
  return value !== null && Number.isFinite(n) ? n : fallback;
}

export class Calibration {
  constructor() {
    this.nudgeMs = number(store.get(KEYS.nudge), 0);
    this.startLatency = number(store.get(KEYS.start), DEFAULT_START_MS);
    this.autoResync = store.get(KEYS.auto) === "1";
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

  /** Learn from a start whose result says the delay was really `estimateMs`. */
  learn(estimateMs) {
    if (!Number.isFinite(estimateMs)) return false;
    const step = clamp(LEARN_RATE * (estimateMs - this.startLatency), -MAX_STEP_MS, MAX_STEP_MS);
    this.startLatency = Math.round(clamp(this.startLatency + step, 0, 500));
    store.set(KEYS.start, this.startLatency);
    return true;
  }

  resetLearned() {
    this.startLatency = DEFAULT_START_MS;
    store.remove(KEYS.start);
  }
}
