/**
 * Timestamp-scheduled audio playback engine using Web Audio API.
 *
 * Design goals:
 * - Schedule start/stop at exact timestamps (in server time)
 * - Track position so we can pause/resume (AudioBufferSourceNode is one-shot)
 * - Correct drift by slightly nudging playbackRate (small, bounded changes)
 *
 * Important mapping:
 * - Server timestamps are in ms, based on server Date.now()
 * - Client maintains offsetMs so serverTime ≈ Date.now() + offsetMs
 * - We convert a target server timestamp into an AudioContext time to schedule precisely.
 */

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

export class AudioEngine {
  constructor({ clock }) {
    this.clock = clock; // object with nowServerMs()

    this.audioCtx = null;
    this.gain = null;
    this.buffer = null;

    this._source = null;
    this._sourceStartedAtAudioTime = 0;
    this._startedAtServerMs = 0;
    this._startOffsetSec = 0;
    this._pausedAtOffsetSec = 0;
    this._playing = false;

    this._driftTimer = null;
    this._lastDriftSec = 0;
  }

  get isReady() {
    return Boolean(this.audioCtx && this.gain && this.buffer);
  }

  get isPlaying() {
    return this._playing;
  }

  get lastDriftSec() {
    return this._lastDriftSec;
  }

  async ensureAudioContext() {
    if (!this.audioCtx) {
      this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      this.gain = this.audioCtx.createGain();
      this.gain.gain.value = 1.0;
      this.gain.connect(this.audioCtx.destination);
    }
    if (this.audioCtx.state !== "running") await this.audioCtx.resume();
  }

  async loadArrayBuffer(arrayBuffer) {
    await this.ensureAudioContext();
    const decoded = await this.audioCtx.decodeAudioData(arrayBuffer.slice(0));
    this.buffer = decoded;
    this._pausedAtOffsetSec = 0;
  }

  /**
   * Convert a target server timestamp into an AudioContext timestamp.
   */
  _serverMsToAudioTimeSec(targetServerMs) {
    const nowServerMs = this.clock.nowServerMs();
    const deltaSec = (targetServerMs - nowServerMs) / 1000;
    return this.audioCtx.currentTime + deltaSec;
  }

  /**
   * Estimate the "expected position" (seconds into the track) based on server time.
   */
  expectedPositionSecAt(serverNowMs) {
    if (!this._playing) return this._pausedAtOffsetSec;
    return this._startOffsetSec + (serverNowMs - this._startedAtServerMs) / 1000;
  }

  /**
   * Estimate actual playing position based on AudioContext timing.
   */
  actualPositionSec() {
    if (!this._playing || !this._source) return this._pausedAtOffsetSec;
    const elapsed = this.audioCtx.currentTime - this._sourceStartedAtAudioTime;
    const rate = this._source.playbackRate?.value ?? 1;
    return this._startOffsetSec + elapsed * rate;
  }

  stopNow() {
    if (this._source) {
      try {
        this._source.stop();
      } catch {}
      this._source.disconnect();
      this._source = null;
    }
    this._playing = false;
    this._stopDriftLoop();
  }

  /**
   * Schedule play at an exact server timestamp.
   * positionSec is where to start within the buffer (0 = beginning).
   */
  schedulePlayAt({ atServerTimeMs, positionSec = 0 }) {
    if (!this.isReady) throw new Error("AudioEngine not ready (buffer/context missing).");
    this.stopNow();

    const offsetSec = clamp(positionSec, 0, Math.max(0, this.buffer.duration - 0.001));
    const audioTime = this._serverMsToAudioTimeSec(atServerTimeMs);

    const source = this.audioCtx.createBufferSource();
    source.buffer = this.buffer;
    source.playbackRate.value = 1.0;
    source.connect(this.gain);

    // Bookkeeping for expected/actual position comparisons.
    this._source = source;
    this._sourceStartedAtAudioTime = audioTime;
    this._startedAtServerMs = atServerTimeMs;
    this._startOffsetSec = offsetSec;
    this._pausedAtOffsetSec = offsetSec;
    this._playing = true;

    // Schedule start precisely.
    source.start(audioTime, offsetSec);

    // When it ends naturally, update state.
    source.onended = () => {
      if (this._source === source) {
        this._playing = false;
        this._source = null;
        this._pausedAtOffsetSec = 0;
        this._stopDriftLoop();
      }
    };

    this._startDriftLoop();
  }

  /**
   * Schedule pause (stop) at an exact server timestamp.
   * We'll compute the position at that moment using server time and store it for resume.
   */
  schedulePauseAt({ atServerTimeMs }) {
    if (!this.isReady) return;
    if (!this._playing || !this._source) return;

    const stopAudioTime = this._serverMsToAudioTimeSec(atServerTimeMs);
    const targetPos = this.expectedPositionSecAt(atServerTimeMs);
    this._pausedAtOffsetSec = clamp(targetPos, 0, Math.max(0, this.buffer.duration));

    try {
      this._source.stop(stopAudioTime);
    } catch {
      // If stop time is in the past, stop immediately.
      this.stopNow();
    }

    // We flip playing flag when stop moment passes (best-effort with setTimeout).
    const nowServer = this.clock.nowServerMs();
    const delayMs = Math.max(0, atServerTimeMs - nowServer + 20);
    setTimeout(() => {
      this._playing = false;
      this._stopDriftLoop();
      if (this._source) {
        try {
          this._source.disconnect();
        } catch {}
        this._source = null;
      }
    }, delayMs);
  }

  scheduleRestartAt({ atServerTimeMs }) {
    this.schedulePlayAt({ atServerTimeMs, positionSec: 0 });
  }

  /**
   * Drift correction loop:
   * - compare expected position (server-time based) to actual position (AudioContext based)
   * - apply a small playbackRate nudge toward reducing the error
   */
  _startDriftLoop() {
    this._stopDriftLoop();
    this._driftTimer = setInterval(() => {
      if (!this._playing || !this._source) return;

      const serverNow = this.clock.nowServerMs();
      const expected = this.expectedPositionSecAt(serverNow);
      const actual = this.actualPositionSec();
      const errorSec = actual - expected; // + means client is ahead
      this._lastDriftSec = errorSec;

      // If we’re close enough, return to nominal rate.
      const nominal = 1.0;
      // Keep this tight: large playbackRate changes are audible (quality/pitch artifacts).
      const maxNudge = 0.006; // ±0.6%

      let targetRate = nominal;
      if (Math.abs(errorSec) > 0.04) {
        // Proportional controller. If ahead, slow down a bit.
        // We intentionally keep gain small to avoid audible modulation.
        const k = 0.18;
        targetRate = clamp(nominal - k * errorSec, nominal - maxNudge, nominal + maxNudge);
      }

      const param = this._source.playbackRate;
      const now = this.audioCtx.currentTime;
      try {
        param.cancelScheduledValues(now);
        // Smoothly approach over ~400ms to avoid "warble".
        param.setTargetAtTime(targetRate, now, 0.20);
      } catch {
        this._source.playbackRate.value = targetRate;
      }
    }, 1100);
  }

  _stopDriftLoop() {
    if (this._driftTimer) clearInterval(this._driftTimer);
    this._driftTimer = null;
    this._lastDriftSec = 0;
  }
}

