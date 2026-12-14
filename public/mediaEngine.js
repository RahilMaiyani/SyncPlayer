/**
 * Streaming-based audio engine (HTMLAudioElement).
 *
 * Why this exists:
 * - WebAudio decodeAudioData generally wants the full file (slow for big FLAC).
 * - <audio> with HTTP Range can start playback quickly (progressive streaming).
 * - We still do timestamp-based scheduling using the synchronized clock.
 *
 * Trade-off:
 * - We cannot schedule sample-accurate start like AudioBufferSourceNode.
 * - For multi-room sync on Wi‑Fi, we combine:
 *   - lead-time scheduling
 *   - periodic drift correction (tiny playbackRate nudges, occasional small seeks)
 */

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

export class MediaEngine {
  constructor({ clock }) {
    this.clock = clock; // { nowServerMs() }

    this.audio = new Audio();
    this.audio.preload = "auto";
    this.audio.crossOrigin = "anonymous";

    this._ready = false;
    this._playing = false;

    this._startedAtServerMs = 0;
    this._startOffsetSec = 0;

    this._driftTimer = null;
    this._lastDriftSec = 0;
    this._integralError = 0;
    this._rebuffering = false;
    this._manualDelayMs = 0;

    // Buffering strategy (tuned for large FLAC over Wi‑Fi on phones)
    this.startBufferSec = 2.0; // wait this much buffered before first play
    this.rebufferSec = 1.0; // if we stall, wait this much then resume

    this.audio.addEventListener("canplay", () => {
      this._ready = true;
    });
    this.audio.addEventListener("playing", () => {
      this._playing = true;
    });
    this.audio.addEventListener("pause", () => {
      this._playing = false;
    });
    this.audio.addEventListener("ended", () => {
      this._playing = false;
      this._stopDriftLoop();
    });

    // If the browser runs out of buffered media, recover by rebuffering and re-seeking to expected position.
    const onStall = () => {
      if (!this._startedAtServerMs) return;
      this._recoverFromStall().catch(() => {});
    };
    this.audio.addEventListener("waiting", onStall);
    this.audio.addEventListener("stalled", onStall);
  }

  get isReady() {
    return this._ready;
  }

  get isPlaying() {
    return this._playing && !this.audio.paused;
  }

  get lastDriftSec() {
    return this._lastDriftSec;
  }

  setSource(url) {
    this._ready = false;
    this._stopDriftLoop();
    this._rebuffering = false;
    this.audio.src = url;
    this.audio.load();
  }

  async ensurePlayable() {
    // On mobile Safari, play() must be triggered by a user gesture.
    // We don't force it here; we just attempt to warm up.
    try {
      await this.audio.play();
      this.audio.pause();
    } catch {
      // ignore
    }
  }

  setManualDelayMs(delayMs) {
    this._manualDelayMs = delayMs;
  }

  expectedPositionSecAt(serverNowMs) {
    if (!this._startedAtServerMs) return this.audio.currentTime || 0;
    const effectiveServerNowMs = serverNowMs - this._manualDelayMs;
    return this._startOffsetSec + (effectiveServerNowMs - this._startedAtServerMs) / 1000;
  }

  actualPositionSec() {
    return this.audio.currentTime || 0;
  }

  stopNow() {
    try {
      this.audio.pause();
    } catch {}
    this._playing = false;
    this._stopDriftLoop();
  }

  bufferedAheadSec() {
    const ct = this.audio.currentTime || 0;
    const b = this.audio.buffered;
    for (let i = 0; i < b.length; i++) {
      const start = b.start(i);
      const end = b.end(i);
      if (ct >= start && ct <= end) return Math.max(0, end - ct);
    }
    return 0;
  }

  async _waitForBufferedAhead(minSec, { timeoutMs = 20000 } = {}) {
    const start = Date.now();
    while (true) {
      if (this.bufferedAheadSec() >= minSec) return true;
      if (Date.now() - start > timeoutMs) return false;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  schedulePlayAt({ atServerTimeMs, positionSec = 0 }) {
    const nowServer = this.clock.nowServerMs();
    const delayMs = Math.max(0, atServerTimeMs - nowServer);

    this._startedAtServerMs = atServerTimeMs;
    this._startOffsetSec = Math.max(0, positionSec);

    setTimeout(async () => {
      // Seek first (best-effort); some browsers clamp until metadata loaded.
      try {
        this.audio.currentTime = this._startOffsetSec;
      } catch {}

      // Gate playback on having enough buffered audio to avoid stutter.
      await this._waitForBufferedAhead(this.startBufferSec, { timeoutMs: 25000 });

      try {
        await this.audio.play();
        this._startDriftLoop();
      } catch {
        // If autoplay is blocked, caller should have asked user to tap "Enable Audio".
      }
    }, delayMs);
  }

  schedulePauseAt({ atServerTimeMs }) {
    const nowServer = this.clock.nowServerMs();
    const delayMs = Math.max(0, atServerTimeMs - nowServer);
    setTimeout(() => {
      try {
        this.audio.pause();
      } catch {}
      this._stopDriftLoop();
    }, delayMs);
  }

  scheduleRestartAt({ atServerTimeMs }) {
    this.schedulePlayAt({ atServerTimeMs, positionSec: 0 });
  }

  async _recoverFromStall() {
    if (this._rebuffering) return;
    this._rebuffering = true;
    this._stopDriftLoop();

    try {
      this.audio.pause();
    } catch {}

    // Wait for buffer to refill a bit, then jump to the expected synced position and resume.
    await this._waitForBufferedAhead(this.rebufferSec, { timeoutMs: 30000 });

    const nowServer = this.clock.nowServerMs();
    const expected = this.expectedPositionSecAt(nowServer);
    const target = clamp(expected, 0, Math.max(0, (this.audio.duration || expected + 1) - 0.001));
    try {
      this.audio.currentTime = target;
    } catch {}

    try {
      await this.audio.play();
      this._startDriftLoop();
    } catch {
      // If user gesture required, the UI's "Enable Audio" must be tapped again.
    } finally {
      this._rebuffering = false;
    }
  }

  _startDriftLoop() {
    this._stopDriftLoop();
    this._driftTimer = setInterval(() => {
      if (!this.isPlaying) return;
      const serverNow = this.clock.nowServerMs();
      const expected = this.expectedPositionSecAt(serverNow);
      const actual = this.actualPositionSec();
      const rawErrorSec = actual - expected; // + means ahead

      // Low-pass filter to smooth out jitter
      this._lastDriftSec = this._lastDriftSec === 0 ? rawErrorSec : (this._lastDriftSec * 0.7 + rawErrorSec * 0.3);
      const smoothError = this._lastDriftSec;

      // Anti-windup for integral
      if (Math.abs(smoothError) < 0.2) {
        this._integralError += smoothError;
      } else {
        this._integralError = 0; // Reset if error is too large
      }
      this._integralError = clamp(this._integralError, -2.0, 2.0);

      const nominal = 1.0;
      const maxNudge = 0.008; // ±0.8%

      // If we're far off, do a small seek (less "warble", more immediate correction).
      if (Math.abs(smoothError) > 0.18) {
        const target = clamp(expected, 0, Math.max(0, (this.audio.duration || expected + 1) - 0.001));
        try {
          this.audio.currentTime = target;
        } catch {}
        this.audio.playbackRate = nominal;
        this._integralError = 0;
        return;
      }

      // PI controller - tightened deadband for perfect sync
      let targetRate = nominal;
      if (Math.abs(smoothError) > 0.015) {
        const kp = 0.20;
        const ki = 0.010;
        const correction = (kp * smoothError) + (ki * this._integralError);
        targetRate = clamp(nominal - correction, nominal - maxNudge, nominal + maxNudge);
      }
      this.audio.playbackRate = targetRate;
    }, 900);
  }

  _stopDriftLoop() {
    if (this._driftTimer) clearInterval(this._driftTimer);
    this._driftTimer = null;
    this._lastDriftSec = 0;
    this._integralError = 0;
    try {
      this.audio.playbackRate = 1.0;
    } catch {}
  }
}

