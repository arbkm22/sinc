// WebSocket that reconnects by itself. Phones drop connections all the time
// (screen lock, Wi-Fi roaming), so a dropped socket is normal, not fatal.

const MIN_DELAY_MS = 500;
const MAX_DELAY_MS = 8000;

// Close codes the server uses.
const CODE_BAD_ROOM = 4400;
const CODE_REPLACED = 4001;

export class Connection {
  /**
   * @param {string} url
   * @param {{onOpen?: Function, onClose?: Function, onMessage?: Function, onStatus?: Function}} handlers
   *   onStatus receives "connecting" | "connected" | "reconnecting" | "replaced" | "failed".
   */
  constructor(url, handlers) {
    this.url = url;
    this.handlers = handlers;
    this.ws = null;
    this.attempt = 0;
    this.retryTimer = null;
  }

  get isOpen() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  connect() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    this.handlers.onStatus?.(this.attempt ? "reconnecting" : "connecting");

    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.handlers.onStatus?.("connected");
      this.handlers.onOpen?.();
    };
    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      this.handlers.onMessage?.(msg);
    };
    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.handlers.onClose?.();
      if (event.code === CODE_BAD_ROOM) return this.handlers.onStatus?.("failed");
      if (event.code === CODE_REPLACED) return this.handlers.onStatus?.("replaced");
      this.scheduleRetry();
    };
    ws.onerror = () => {}; // onclose follows and handles it
  }

  /** Try again right away (tab became visible, network came back, user tapped). */
  reconnectNow() {
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    this.attempt = Math.max(this.attempt, 1);
    this.connect();
  }

  scheduleRetry() {
    const base = Math.min(MAX_DELAY_MS, MIN_DELAY_MS * 2 ** this.attempt);
    this.attempt += 1;
    this.handlers.onStatus?.("reconnecting");
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), base / 2 + Math.random() * (base / 2));
  }

  send(message) {
    if (!this.isOpen) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }
}
