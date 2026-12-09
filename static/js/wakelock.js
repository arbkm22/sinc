// Keep the screen on while in a room: when a phone sleeps, YouTube stops.
// Browsers only offer this on HTTPS pages, and drop the lock whenever the page
// is hidden, so it is requested again each time the page comes back.

let lock = null;
let wanted = false;

export function wakeLockSupported() {
  return window.isSecureContext && "wakeLock" in navigator;
}

async function acquire() {
  if (!wanted || lock || !wakeLockSupported() || document.visibilityState !== "visible") return;
  try {
    lock = await navigator.wakeLock.request("screen");
    lock.addEventListener("release", () => {
      lock = null;
    });
  } catch {
    lock = null; // e.g. battery saver; nothing more we can do
  }
}

export function keepScreenOn() {
  wanted = true;
  acquire();
}

document.addEventListener("visibilitychange", acquire);
