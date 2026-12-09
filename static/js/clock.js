// Works out the difference between this phone's clock and the server's, the
// way NTP does: send our time, the server answers with its time, and half the
// round trip is assumed to be travel each way. Round trips that took longest
// are the least reliable, so only the quickest samples are averaged.

const WINDOW = 20;
const BURST = 8;
const BURST_GAP_MS = 100;
const STEADY_GAP_MS = 2000;
const MIN_SAMPLES = 3;

export class ClockSync {
  constructor(send) {
    this.send = send;
    this.samples = [];
    this.offsetMs = 0;
    this.rttMs = null;
    this.synced = false;
    this.onSynced = null; // called each time we go from unsynced to synced
    this.steadyTimer = null;
    this.burstTimer = null;
  }

  serverNow() {
    return performance.now() + this.offsetMs;
  }

  /** Forget old samples: after a reconnect (the server may have restarted) or a sleep. */
  reset() {
    this.samples = [];
    this.synced = false;
  }

  start() {
    this.stop();
    this.burst();
    this.steadyTimer = setInterval(() => this.ping(), STEADY_GAP_MS);
  }

  stop() {
    clearInterval(this.steadyTimer);
    clearInterval(this.burstTimer);
    this.steadyTimer = this.burstTimer = null;
  }

  burst() {
    clearInterval(this.burstTimer);
    let sent = 0;
    const tick = () => {
      this.ping();
      if (++sent >= BURST) {
        clearInterval(this.burstTimer);
        this.burstTimer = null;
      }
    };
    tick();
    this.burstTimer = setInterval(tick, BURST_GAP_MS);
  }

  ping() {
    this.send({ type: "ping", t0: performance.now() });
  }

  handlePong({ t0, t1, t2 }) {
    const t3 = performance.now();
    const rtt = t3 - t0 - (t2 - t1);
    if (!(rtt >= 0 && rtt < 5000)) return;
    const offset = (t1 - t0 + (t2 - t3)) / 2;

    this.samples.push({ rtt, offset });
    if (this.samples.length > WINDOW) this.samples.shift();

    const minRtt = Math.min(...this.samples.map((s) => s.rtt));
    const best = this.samples.filter((s) => s.rtt <= minRtt * 1.5 + 2);
    this.offsetMs = best.reduce((sum, s) => sum + s.offset, 0) / best.length;
    this.rttMs = best.reduce((sum, s) => sum + s.rtt, 0) / best.length;

    if (!this.synced && this.samples.length >= MIN_SAMPLES) {
      this.synced = true;
      this.onSynced?.();
    }
  }
}
