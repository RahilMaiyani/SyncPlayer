/**
 * Clock synchronization helper (client-side).
 *
 * We treat the server's Date.now() clock as authoritative.
 * The client estimates an offset such that:
 *   syncedServerTimeMs ≈ Date.now() + offsetMs
 *
 * Sync algorithm (NTP-style, simplified):
 * - client sends ping with t0 (client Date.now())
 * - server timestamps receive/send: t1/t2 (server Date.now() on receive/send)
 * - client receives at t3 (client Date.now())
 *
 * Classic NTP offset estimate:
 *   offset ≈ ((t1 + t2) / 2) - ((t0 + t3) / 2)
 * RTT estimate:
 *   rtt ≈ (t3 - t0) - (t2 - t1)
 *
 * We take multiple samples and prefer the lowest RTT samples to reduce jitter bias.
 */

function highResNow() {
  return performance.timeOrigin + performance.now();
}

export class ClockSync {
  constructor({ sendPing, sampleWindow = 12 } = {}) {
    this._sendPing = sendPing;
    this._sampleWindow = sampleWindow;

    this._seq = 1;
    this._pending = new Map(); // seq -> t0
    this._samples = []; // { offsetMs, rttMs, atMs }

    this.offsetMs = 0;
    this.rttMs = 0;
    this.jitterMs = 0;
  }

  nowServerMs() {
    return highResNow() + this.offsetMs;
  }

  localPerformanceTimeForServerMs(serverTimeMs) {
    return serverTimeMs - this.offsetMs - performance.timeOrigin;
  }

  /**
   * Kick off a burst of sync pings. We do bursts instead of a single ping
   * because Wi‑Fi jitter can easily be tens of milliseconds.
   */
  async burst({ count = 8, intervalMs = 120 } = {}) {
    for (let i = 0; i < count; i++) {
      this.pingOnce();
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  pingOnce() {
    const seq = this._seq++;
    const t0 = highResNow();
    this._pending.set(seq, t0);
    if (this._pending.size > 64) this._pending.delete(this._pending.keys().next().value);
    this._sendPing({ type: "sync:ping", seq, t0 });
  }

  onPong({ seq, t0, t1, t2 }) {
    const t3 = highResNow();
    const t0Local = this._pending.get(seq);
    this._pending.delete(seq);
    if (!Number.isFinite(t0Local)) return;

    // NTP-style estimates
    const rttMs = (t3 - t0Local) - (Number(t2) - Number(t1));
    const offsetMs = (Number(t1) + Number(t2)) / 2 - (t0Local + t3) / 2;

    if (!Number.isFinite(rttMs) || !Number.isFinite(offsetMs) || rttMs <= 0) return;

    this._samples.push({ offsetMs, rttMs, atMs: t3 });
    if (this._samples.length > this._sampleWindow) this._samples.shift();

    // Prefer low-RTT samples (less queueing/jitter bias). Take best 50%.
    const sortedRtt = [...this._samples].sort((a, b) => a.rttMs - b.rttMs);
    const take = Math.max(3, Math.floor(sortedRtt.length / 2));
    const best = sortedRtt.slice(0, take);

    const sortedOffsets = [...best].sort((a, b) => a.offsetMs - b.offsetMs);
    const medianOffset = sortedOffsets[Math.floor(sortedOffsets.length / 2)].offsetMs;
    const avgRtt = best.reduce((s, x) => s + x.rttMs, 0) / best.length;
    const jitter = best.reduce((s, x) => s + Math.abs(x.offsetMs - medianOffset), 0) / best.length;

    // Smooth offset a bit to avoid abrupt jumps; keep it responsive.
    const alpha = 0.20;
    this.offsetMs = this.offsetMs === 0 ? medianOffset : this.offsetMs * (1 - alpha) + medianOffset * alpha;
    this.rttMs = avgRtt;
    this.jitterMs = jitter;
  }
}

