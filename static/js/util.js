export const $ = (id) => document.getElementById(id);

export function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60).toString().padStart(2, "0");
  return h ? `${h}:${m.toString().padStart(2, "0")}:${s}` : `${m}:${s}`;
}

export function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function makeStore(getStorage) {
  return {
    get(key, fallback = null) {
      try {
        const value = getStorage().getItem(key);
        return value === null ? fallback : value;
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        getStorage().setItem(key, String(value));
      } catch {
        /* private mode or storage full: settings just won't persist */
      }
    },
    remove(key) {
      try {
        getStorage().removeItem(key);
      } catch {}
    },
  };
}

/** Survives restarts; shared by every tab of this browser. */
export const store = makeStore(() => window.localStorage);
/** Survives reloads of this tab only. */
export const tabStore = makeStore(() => window.sessionStorage);

const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L

function randomFrom(chars, length) {
  // getRandomValues works over plain HTTP (randomUUID needs HTTPS).
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

export const randomId = (length = 16) => randomFrom(ID_CHARS, length);
export const randomRoomCode = () => randomFrom(CODE_CHARS, 5);

export const ROOM_CODE_RE = /^[A-Z0-9]{3,12}$/;

/** iPhone or iPad (iPads also report themselves as a Mac, but with touch). */
export function isIOS() {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export function defaultDeviceName() {
  const ua = navigator.userAgent;
  const kind = /iPhone/.test(ua) ? "iPhone"
    : /iPad/.test(ua) ? "iPad"
    : /Android/.test(ua) ? "Android"
    : /Macintosh/.test(ua) ? "Mac"
    : /Windows/.test(ua) ? "PC"
    : "Device";
  return `${kind} ${10 + Math.floor(Math.random() * 90)}`;
}
