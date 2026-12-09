// Thin wrapper around the YouTube IFrame player.
//
// Two things about YouTube's player shape this file:
//  - seekTo() STARTS playback unless the player is already PAUSED, so a video
//    is only ever positioned with seekTo() while paused.
//  - How long playVideo() takes to start depends on whether the video is
//    buffered: about 60 ms (and steady) when it is, 0.5–1.5 s (and different
//    every time) when it isn't. So before any start, prepare() gets the video
//    paused at the right spot with data buffered, by playing it muted until it
//    really plays and pausing it again.

import { sleep } from "./timer.js";

export const PS = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };

const PRIME_TIMEOUT_MS = 8000;

let apiPromise = null;

function loadYouTubeApi() {
  if (!apiPromise) {
    apiPromise = new Promise((resolve, reject) => {
      if (window.YT?.Player) return resolve(window.YT);
      const previous = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        previous?.();
        resolve(window.YT);
      };
      const script = document.createElement("script");
      script.src = "https://www.youtube.com/iframe_api";
      script.onerror = () => {
        apiPromise = null;
        reject(new Error("Couldn't load YouTube. Is this phone online?"));
      };
      document.head.append(script);
    });
  }
  return apiPromise;
}

const ERROR_TEXT = {
  2: "This video link is invalid.",
  5: "This phone's browser can't play this video.",
  100: "This video was removed or is private.",
  101: "The owner doesn't allow this video to play outside YouTube.",
  150: "The owner doesn't allow this video to play outside YouTube.",
  153: "YouTube refused to play this video here.",
};

export function playerErrorText(code) {
  return ERROR_TEXT[code] ?? `YouTube player error (code ${code}).`;
}

export class YouTubePlayer {
  constructor(elementId, { onReady, onStateChange, onError } = {}) {
    this.elementId = elementId;
    this.handlers = { onReady, onStateChange, onError };
    this.p = null;
    this.ready = false;
    this.videoId = null;
    this.priming = false; // playing muted to buffer, not real playback
    this.prepGen = 0; // bumped by every prepare()/stop(), so older ones give up
  }

  async init() {
    const YT = await loadYouTubeApi();
    await new Promise((resolve) => {
      this.p = new YT.Player(this.elementId, {
        width: "100%",
        height: "100%",
        playerVars: {
          playsinline: 1,
          controls: 0, // all control goes through the room, never YouTube's own buttons
          disablekb: 1,
          fs: 0,
          rel: 0,
          iv_load_policy: 3,
          origin: location.origin,
        },
        events: {
          onReady: () => {
            this.ready = true;
            resolve();
            this.handlers.onReady?.();
          },
          onStateChange: (event) => this.handlers.onStateChange?.(event.data),
          onError: (event) => this.handlers.onError?.(event.data),
        },
      });
    });
  }

  state() {
    try {
      return this.p.getPlayerState();
    } catch {
      return PS.UNSTARTED;
    }
  }

  currentTime() {
    try {
      return this.p.getCurrentTime() || 0;
    } catch {
      return 0;
    }
  }

  duration() {
    try {
      return this.p.getDuration() || 0;
    } catch {
      return 0;
    }
  }

  /** { video_id, title } of what the player has loaded, as far as it knows. */
  videoData() {
    try {
      return this.p.getVideoData() || {};
    } catch {
      return {};
    }
  }

  /** Speeds this video can play at, e.g. [0.25 … 2]; [1] if it can't change speed. */
  rates() {
    try {
      return this.p.getAvailablePlaybackRates() || [1];
    } catch {
      return [1];
    }
  }

  setRate(rate) {
    try {
      this.p.setPlaybackRate(rate);
    } catch {}
  }

  /** True if the loaded video hasn't started playing (cued, never started, or ended). */
  notStarted() {
    const st = this.state();
    return st === PS.UNSTARTED || st === PS.CUED || st === PS.ENDED;
  }

  async waitFor(states, timeoutMs, gen) {
    const end = performance.now() + timeoutMs;
    while (performance.now() < end) {
      if (gen !== this.prepGen) return false;
      if (states.includes(this.state())) return true;
      await sleep(20);
    }
    return false;
  }

  /**
   * Get `videoId` paused at `pos` seconds with video buffered, ready for a
   * quick, predictable start. Resolves to { warm } (warm: buffered), or null
   * if a newer prepare() or stop() replaced this one.
   */
  async prepare(videoId, pos) {
    const gen = ++this.prepGen;
    let warm = true;

    if (videoId !== this.videoId || this.notStarted()) {
      this.videoId = videoId;
      this.priming = true;
      this.p.mute();
      this.p.loadVideoById({ videoId, startSeconds: pos });
      warm = await this.waitFor([PS.PLAYING], PRIME_TIMEOUT_MS, gen);
      if (gen !== this.prepGen) return null;
      this.p.pauseVideo();
      if (warm) await this.waitFor([PS.PAUSED], 2000, gen);
      if (gen !== this.prepGen) return null;
      this.priming = false;
      if (!warm) {
        // Even muted playback was refused (e.g. iOS Low Power Mode) or the
        // network is very slow: just wait at the spot, cued.
        this.p.cueVideoById({ videoId, startSeconds: pos });
        this.p.unMute();
        return { warm: false };
      }
    } else {
      const st = this.state();
      if (st === PS.PLAYING || st === PS.BUFFERING) {
        this.p.pauseVideo();
        await this.waitFor([PS.PAUSED], 2000, gen);
        if (gen !== this.prepGen) return null;
      }
    }

    this.seekPaused(pos);
    this.p.unMute(); // safe while paused
    return { warm };
  }

  /** Move to `pos` without starting playback. */
  seekPaused(pos) {
    const st = this.state();
    if (st === PS.PAUSED) {
      this.p.seekTo(pos, true);
    } else if (this.notStarted()) {
      this.p.cueVideoById({ videoId: this.videoId, startSeconds: pos });
    } else {
      this.p.pauseVideo();
      this.p.seekTo(pos, true);
    }
  }

  play() {
    this.unMute();
    this.p.playVideo();
  }

  /** Start at `pos` immediately (used inside a tap, where it must happen right away). */
  seekAndPlay(pos) {
    this.cancel();
    this.unMute();
    if (this.notStarted()) {
      // Seeking a video that hasn't started fails (error 2): load it at the spot.
      this.p.loadVideoById({ videoId: this.videoId, startSeconds: pos });
      return;
    }
    this.p.seekTo(pos, true);
    this.p.playVideo();
  }

  pause() {
    this.p.pauseVideo();
  }

  /** Abandon any prepare() in progress. */
  cancel() {
    this.prepGen += 1;
    this.priming = false;
  }

  stop() {
    this.cancel();
    this.videoId = null;
    try {
      this.p.stopVideo();
      this.p.unMute();
    } catch {}
  }

  unMute() {
    try {
      this.p.unMute();
    } catch {}
  }
}
