// Timers that keep good time even in a background tab.
//
// Browsers slow normal timers in a tab you aren't looking at (Chrome runs them
// at most once a second), which would make that device start late. Timers in a
// Web Worker aren't slowed, so the waiting happens there.

let worker = null; // null: not tried yet; false: unavailable
let nextId = 1;
const callbacks = new Map();
const fallback = new Map(); // id -> setTimeout handle, when there is no worker

const WORKER_SRC = `
const timers = new Map();
onmessage = (e) => {
  const [kind, id, ms] = e.data;
  if (kind === "set") {
    timers.set(id, setTimeout(() => { timers.delete(id); postMessage(id); }, ms));
  } else {
    clearTimeout(timers.get(id));
    timers.delete(id);
  }
};`;

function getWorker() {
  if (worker === null) {
    try {
      worker = new Worker(URL.createObjectURL(new Blob([WORKER_SRC], { type: "text/javascript" })));
      worker.onmessage = (e) => {
        const fn = callbacks.get(e.data);
        callbacks.delete(e.data);
        fn?.();
      };
    } catch {
      worker = false;
    }
  }
  return worker;
}

/** Like setTimeout, but not slowed down in background tabs. */
export function setTimer(fn, ms) {
  const id = nextId++;
  callbacks.set(id, fn);
  const w = getWorker();
  if (w) {
    w.postMessage(["set", id, Math.max(0, ms)]);
  } else {
    fallback.set(id, setTimeout(() => {
      fallback.delete(id);
      callbacks.delete(id);
      fn();
    }, ms));
  }
  return id;
}

export function clearTimer(id) {
  if (id == null || !callbacks.has(id)) return;
  callbacks.delete(id);
  if (fallback.has(id)) {
    clearTimeout(fallback.get(id));
    fallback.delete(id);
  } else if (worker) {
    worker.postMessage(["clear", id]);
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimer(resolve, ms));
