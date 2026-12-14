/**
 * Lightweight WebSocket JSON wrapper with auto-reconnect.
 */

export class JsonWs {
  constructor({ url, onMessage, onOpen, onClose }) {
    this.url = url;
    this.onMessage = onMessage;
    this.onOpen = onOpen;
    this.onClose = onClose;

    this.ws = null;
    this._shouldRun = false;
    this._reconnectTimer = null;
    this._backoffMs = 250;
  }

  start() {
    this._shouldRun = true;
    this._connect();
  }

  stop() {
    this._shouldRun = false;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    try {
      this.ws?.close();
    } catch {}
    this.ws = null;
  }

  send(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  _connect() {
    if (!this._shouldRun) return;
    this.ws = new WebSocket(this.url);

    this.ws.addEventListener("open", () => {
      this._backoffMs = 250;
      this.onOpen?.();
    });

    this.ws.addEventListener("close", () => {
      this.onClose?.();
      if (!this._shouldRun) return;
      const wait = this._backoffMs;
      this._backoffMs = Math.min(4000, Math.floor(this._backoffMs * 1.6));
      this._reconnectTimer = setTimeout(() => this._connect(), wait);
    });

    this.ws.addEventListener("message", (evt) => {
      let msg = null;
      try {
        msg = JSON.parse(String(evt.data));
      } catch {
        return;
      }
      this.onMessage?.(msg);
    });
  }
}

