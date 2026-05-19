import { JsonWs } from "/wsClient.js";
import { ClockSync } from "/sync.js";
import { AudioEngine } from "/audioEngine.js";

const $ = (id) => document.getElementById(id);

function safeUuid() {
  // crypto.randomUUID may be unavailable on non-secure (http://) origins in some browsers.
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const buf = new Uint8Array(16);
  (globalThis.crypto || window.crypto).getRandomValues(buf);
  // RFC4122-ish v4
  buf[6] = (buf[6] & 0x0f) | 0x40;
  buf[8] = (buf[8] & 0x3f) | 0x80;
  const hex = [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const el = {
  pillDevice: $("pillDevice"),
  wsDot: $("wsDot"),
  wsText: $("wsText"),
  btnEnableAudio: $("btnEnableAudio"),
  btnRename: $("btnRename"),
  deviceNameText: $("deviceNameText"),
  sessionText: $("sessionText"),
  offsetText: $("offsetText"),
  rttText: $("rttText"),
  audioText: $("audioText"),
  playText: $("playText"),
  btnLocalRestart: $("btnLocalRestart"),
  audioDot: $("audioDot"),
  trackName: $("trackName"),
  progressBar: $("progressBar"),
  posText: $("posText"),
  durText: $("durText"),
  wakeText: $("wakeText"),
};

const LEAD_TIME_MS = 3000;

function setWsStatus({ ok, text }) {
  el.wsText.textContent = text;
  el.wsDot.className = `dot ${ok ? "good" : "warn"}`;
}

function parseSessionIdFromUrl() {
  // /join/:sessionId
  const parts = location.pathname.split("/").filter(Boolean);
  if (parts[0] === "join" && parts[1]) return parts[1];
  return null;
}

function fmt(x, digits = 0) {
  if (!Number.isFinite(x)) return "—";
  return Number(x).toFixed(digits);
}

const deviceId = localStorage.getItem("syncplayer:deviceId") || `dev_${safeUuid()}`;
localStorage.setItem("syncplayer:deviceId", deviceId);
let deviceName = localStorage.getItem("syncplayer:deviceName");
const askedName = localStorage.getItem("syncplayer:askedName");
if (!askedName || !deviceName || /^Client-/.test(deviceName)) {
  // First run: ask user for a friendly name so the host can identify this device.
  const suggested = `Phone-${(navigator.platform || "Device").replace(/\s+/g, "").slice(0, 10)}`;
  deviceName = (window.prompt("Name this device (shown on host):", suggested) || suggested).trim() || suggested;
  localStorage.setItem("syncplayer:deviceName", deviceName);
  localStorage.setItem("syncplayer:askedName", "1");
}

el.pillDevice.textContent = `Device: ${deviceName}`;
if (el.deviceNameText) el.deviceNameText.textContent = deviceName;

const sessionId = parseSessionIdFromUrl();
el.sessionText.textContent = sessionId || "—";

const clock = new ClockSync({
  sendPing: (msg) => ws?.send(msg),
});

const engine = new AudioEngine({ clock });

let ws = null;
let currentAudio = null;
let telemetryTimer = null;
let pendingPlaybackCmd = null;
let playbackState = null;
let wakeLock = null;
let downloadInfo = { phase: "idle", receivedBytes: 0, totalBytes: 0, percent: 0 };

function setAudioStatus({ ok, text }) {
  el.audioText.textContent = text;
  el.audioDot.className = `dot ${ok ? "good" : "warn"}`;
}

async function setWakeLock(enabled) {
  if (!("wakeLock" in navigator)) {
    el.wakeText.textContent = "Not supported";
    return;
  }
  try {
    if (enabled) {
      if (!wakeLock) wakeLock = await navigator.wakeLock.request("screen");
      el.wakeText.textContent = "On";
    } else {
      await wakeLock?.release();
      wakeLock = null;
      el.wakeText.textContent = "Off";
    }
  } catch {
    el.wakeText.textContent = "Blocked";
  }
}

function wsUrl() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const sid = encodeURIComponent(sessionId);
  return `${proto}://${location.host}/?role=client&sessionId=${sid}&deviceId=${encodeURIComponent(deviceId)}&name=${encodeURIComponent(
    deviceName
  )}`;
}

async function fetchAndDecodeAudio(audio) {
  currentAudio = audio;
  el.trackName.textContent = audio.originalName || "Unknown track";
  setAudioStatus({ ok: false, text: "Downloading…" });
  downloadInfo = { phase: "downloading", receivedBytes: 0, totalBytes: 0, percent: 0 };

  const res = await fetch(audio.url, { cache: "no-store" });
  const total = Number(res.headers.get("Content-Length") || 0);
  downloadInfo.totalBytes = Number.isFinite(total) ? total : 0;

  if (!res.body) {
    const ab = await res.arrayBuffer();
    downloadInfo = { phase: "decoding", receivedBytes: ab.byteLength, totalBytes: total || ab.byteLength, percent: 1 };
    setAudioStatus({ ok: false, text: "Decoding…" });
    await engine.loadArrayBuffer(ab);
  } else {
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;

    while (true) {
      // eslint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
      downloadInfo.receivedBytes = received;
      downloadInfo.percent = downloadInfo.totalBytes ? received / downloadInfo.totalBytes : 0;

      const mb = (x) => `${(x / (1024 * 1024)).toFixed(1)}MB`;
      const pct = downloadInfo.totalBytes ? `${Math.round(downloadInfo.percent * 100)}%` : "…";
      setAudioStatus({
        ok: false,
        text: downloadInfo.totalBytes ? `Downloading ${mb(received)} / ${mb(downloadInfo.totalBytes)} (${pct})` : `Downloading ${mb(received)}…`,
      });
    }

    downloadInfo.phase = "decoding";
    setAudioStatus({ ok: false, text: "Decoding…" });
    const ab = new Uint8Array(received);
    let off = 0;
    for (const c of chunks) {
      ab.set(c, off);
      off += c.byteLength;
    }
    await engine.loadArrayBuffer(ab.buffer);
  }

  downloadInfo = { phase: "ready", receivedBytes: downloadInfo.receivedBytes, totalBytes: downloadInfo.totalBytes, percent: 1 };
  setAudioStatus({ ok: true, text: "Ready" });
  el.btnLocalRestart.disabled = false;

  // If we received a scheduled command while buffering, run it now.
  if (pendingPlaybackCmd) {
    const cmd = pendingPlaybackCmd;
    pendingPlaybackCmd = null;
    const nowServer = clock.nowServerMs();
    if (cmd.atServerTimeMs < nowServer + 120) cmd.atServerTimeMs = nowServer + 120;
    scheduleCommand(cmd);
  } else if (playbackState?.status === "playing") {
    // Joined mid-play: seek to expected position and start ASAP (timestamp-based).
    const nowS = clock.nowServerMs();
    const expectedPos = playbackState.positionSec + (nowS - playbackState.startedAtServerTimeMs) / 1000;
    engine.schedulePlayAt({ atServerTimeMs: nowS + 220, positionSec: Math.max(0, expectedPos) });
  }
}

function scheduleCommand(cmd) {
  if (!engine.isReady) {
    el.playText.textContent = "Waiting for audio…";
    pendingPlaybackCmd = cmd; // queue latest command until ready
    return;
  }

  if (cmd.command === "play") {
    // If host doesn't provide position, use paused offset (engine tracks it).
    const positionSec = Number.isFinite(cmd.positionSec) ? cmd.positionSec : engine.actualPositionSec();
    engine.schedulePlayAt({ atServerTimeMs: cmd.atServerTimeMs, positionSec });
    el.playText.textContent = `Scheduled PLAY at ${new Date(cmd.atServerTimeMs).toLocaleTimeString()}`;
    setWakeLock(true);
  } else if (cmd.command === "pause") {
    engine.schedulePauseAt({ atServerTimeMs: cmd.atServerTimeMs });
    el.playText.textContent = `Scheduled PAUSE at ${new Date(cmd.atServerTimeMs).toLocaleTimeString()}`;
    setWakeLock(false);
  } else if (cmd.command === "restart") {
    engine.scheduleRestartAt({ atServerTimeMs: cmd.atServerTimeMs });
    el.playText.textContent = `Scheduled RESTART at ${new Date(cmd.atServerTimeMs).toLocaleTimeString()}`;
    setWakeLock(true);
  }
}

function startTelemetry() {
  if (telemetryTimer) clearInterval(telemetryTimer);
  telemetryTimer = setInterval(() => {
    const serverNow = clock.nowServerMs();
    const positionSec = engine.isReady ? engine.actualPositionSec() : 0;
    const driftSec = engine.lastDriftSec || 0;
    ws.send({
      type: "client:telemetry",
      offsetMs: clock.offsetMs,
      rttMs: clock.rttMs,
      jitterMs: clock.jitterMs,
      state: engine.isPlaying ? "playing" : engine.isReady ? "ready" : "idle",
      positionSec,
      driftSec,
      download: downloadInfo,
      serverNowMs: serverNow,
    });
    el.offsetText.textContent = `${fmt(clock.offsetMs)} ms`;
    el.rttText.textContent = `${fmt(clock.rttMs)} / ${fmt(clock.jitterMs)}`;

    // Player UI progress
    const dur = engine.buffer?.duration;
    const pos = positionSec || 0;
    if (Number.isFinite(dur) && dur > 0) {
      el.durText.textContent = formatTime(dur);
      el.posText.textContent = formatTime(pos);
      el.progressBar.style.width = `${Math.max(0, Math.min(100, (pos / dur) * 100))}%`;
    } else {
      el.durText.textContent = "—:—";
      el.posText.textContent = formatTime(pos);
      el.progressBar.style.width = "0%";
    }
  }, 700);
}

function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

function connectWs() {
  ws = new JsonWs({
    url: wsUrl(),
    onOpen: () => {
      setWsStatus({ ok: true, text: "Connected" });
      // Initial sync burst for stable offset.
      clock.burst({ count: 10, intervalMs: 110 });
      startTelemetry();
    },
    onClose: () => setWsStatus({ ok: false, text: "Reconnecting…" }),
    onMessage: async (msg) => {
      if (msg.type === "client:welcome") {
        playbackState = msg.playback || playbackState;
        if (msg.currentAudio) {
          currentAudio = msg.currentAudio;
          el.trackName.textContent = currentAudio.originalName || "Unknown track";
          setAudioStatus({ ok: false, text: "Available" });
        }
        // A second burst after welcome reduces bias.
        clock.burst({ count: 8, intervalMs: 130 });
      }

      if (msg.type === "sync:pong") clock.onPong(msg);
      if (msg.type === "sync:force") clock.burst({ count: 12, intervalMs: 90 });

      if (msg.type === "audio:available") {
        currentAudio = msg.audio;
        el.trackName.textContent = currentAudio.originalName || "Unknown track";
        setAudioStatus({ ok: false, text: "Preparing…" });
        await fetchAndDecodeAudio(currentAudio);
      }

      if (msg.type === "playback:state") {
        playbackState = msg.playback || playbackState;
      }

      if (msg.type === "playback:command") {
        // Defensive: ensure we have some lead time; if command arrives late, still schedule ASAP.
        const nowServer = clock.nowServerMs();
        if (msg.atServerTimeMs < nowServer + 30) {
          msg.atServerTimeMs = nowServer + 30;
        }
        scheduleCommand(msg);
      }
    },
  });
  ws.start();
}

// UI actions
el.btnEnableAudio.addEventListener("click", async () => {
  await engine.ensureAudioContext();
  el.btnEnableAudio.textContent = "Audio Enabled";
  el.btnEnableAudio.disabled = true;
  if (currentAudio && !engine.buffer) await fetchAndDecodeAudio(currentAudio);
  await setWakeLock(true);
});

el.btnRename?.addEventListener("click", () => {
  const current = localStorage.getItem("syncplayer:deviceName") || deviceName || "";
  const next = (window.prompt("Rename this device:", current) || current).trim();
  if (!next) return;
  localStorage.setItem("syncplayer:deviceName", next);
  localStorage.setItem("syncplayer:askedName", "1");
  location.reload();
});

el.btnLocalRestart.addEventListener("click", async () => {
  if (!engine.isReady) return;
  const at = clock.nowServerMs() + LEAD_TIME_MS;
  engine.scheduleRestartAt({ atServerTimeMs: at });
  el.playText.textContent = "Local restart scheduled (debug).";
});

// Auto-recover after phone sleeps / tab is backgrounded:
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    clock.burst({ count: 10, intervalMs: 90 });
    // If server says we should be playing, seek toward expected and resume.
    if (playbackState?.status === "playing" && currentAudio) {
      const nowS = clock.nowServerMs();
      const expectedPos = playbackState.positionSec + (nowS - playbackState.startedAtServerTimeMs) / 1000;
      engine.schedulePlayAt({ atServerTimeMs: nowS + 220, positionSec: Math.max(0, expectedPos) });
      setWakeLock(true);
    }
  }
});

if (!sessionId) {
  setWsStatus({ ok: false, text: "Invalid join URL" });
  el.playText.textContent = "Open the join link shown on the host dashboard.";
} else {
  setAudioStatus({ ok: false, text: "None" });
  connectWs();
}

