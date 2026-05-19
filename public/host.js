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
  pillSession: $("pillSession"),
  joinUrl: $("joinUrl"),
  qrImg: $("qrImg"),
  btnCopy: $("btnCopy"),
  fileAudio: $("fileAudio"),
  btnUpload: $("btnUpload"),
  uploadText: $("uploadText"),
  audioInfo: $("audioInfo"),
  wsDot: $("wsDot"),
  wsText: $("wsText"),
  btnEnableAudio: $("btnEnableAudio"),
  btnPlay: $("btnPlay"),
  btnPause: $("btnPause"),
  btnRestart: $("btnRestart"),
  btnResync: $("btnResync"),
  devicesBody: $("devicesBody"),
  leadTime: $("leadTime"),
};

const leadTimeMs = 3000;
let playback = null;

const deviceId = localStorage.getItem("syncplayer:hostDeviceId") || `host_${safeUuid()}`;
localStorage.setItem("syncplayer:hostDeviceId", deviceId);

let session = null;
let currentAudio = null;

// Host preview engine is optional (lets host hear local playback).
// We still run clock sync so the host row shows offset/RTT/jitter too.
const clock = new ClockSync({ sendPing: (msg) => ws?.send(msg) });
const engine = new AudioEngine({ clock });

function setWsStatus({ ok, text }) {
  el.wsText.textContent = text;
  el.wsDot.className = `dot ${ok ? "good" : "warn"}`;
}

function fmtMs(x) {
  if (!Number.isFinite(x)) return "—";
  return String(Math.round(x));
}

function fmtSince(ms) {
  if (!ms) return "—";
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  return `${m}m ago`;
}

function renderDevices(devices) {
  if (!devices?.length) {
    el.devicesBody.innerHTML = `<tr><td colspan="8" class="muted">No clients connected yet.</td></tr>`;
    if (el.leadTime) el.leadTime.textContent = `${leadTimeMs} ms`;
    return;
  }
  if (el.leadTime) el.leadTime.textContent = `${leadTimeMs} ms`;

  el.devicesBody.innerHTML = devices
    .map((d) => {
      const t = d.telemetry;
      let stateText = t ? t.state : "—";
      const dl = t?.download;
      if (dl && dl.phase && dl.phase !== "idle" && dl.phase !== "ready") {
        const pct = dl.totalBytes ? `${Math.round((dl.receivedBytes / dl.totalBytes) * 100)}%` : "";
        stateText = `${dl.phase}${pct ? ` ${pct}` : ""}`;
      }
      return `<tr>
        <td class="mono">${(d.name || "Client").slice(0, 22)}<div class="muted mono" style="font-size:12px">${d.deviceId}</div></td>
        <td class="mono">${t ? fmtMs(t.offsetMs) : "—"}</td>
        <td class="mono">${t ? fmtMs(t.rttMs) : "—"}</td>
        <td class="mono">${t ? fmtMs(t.jitterMs) : "—"}</td>
        <td class="mono">${stateText}</td>
        <td class="mono">${t ? (Number(t.positionSec).toFixed(2)) : "—"}</td>
        <td class="mono">${t ? (Number(t.driftSec).toFixed(3)) : "—"}</td>
        <td class="mono">${t ? fmtSince(t.updatedAt) : "—"}</td>
      </tr>`;
    })
    .join("");
}

function setAudioInfo(audio) {
  currentAudio = audio || null;
  if (!audio) {
    el.audioInfo.textContent = "None";
    el.btnPlay.disabled = true;
    el.btnPause.disabled = true;
    el.btnRestart.disabled = true;
    el.btnResync.disabled = true;
    return;
  }
  el.audioInfo.textContent = `${audio.originalName} (${Math.round(audio.size / 1024)} KB)`;
  el.btnPlay.disabled = false;
  el.btnPause.disabled = false;
  el.btnRestart.disabled = false;
  el.btnResync.disabled = false;
}

async function loadSession() {
  const res = await fetch("/api/session", { cache: "no-store" });
  session = await res.json();
  el.pillSession.textContent = `Session: ${session.sessionId}`;
  el.joinUrl.textContent = session.joinUrl;
  el.qrImg.src = session.qrDataUrl;
  setAudioInfo(session.currentAudio);
}

function wsUrl() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const sessionId = encodeURIComponent(session.sessionId);
  const name = encodeURIComponent(`Host-${navigator.platform || "Device"}`);
  return `${proto}://${location.host}/?role=host&sessionId=${sessionId}&deviceId=${encodeURIComponent(deviceId)}&name=${name}`;
}

let ws = null;

function connectWs() {
  ws = new JsonWs({
    url: wsUrl(),
    onOpen: () => {
      setWsStatus({ ok: true, text: "Connected" });
      clock.burst({ count: 10, intervalMs: 90 });
      startHostTelemetry();
    },
    onClose: () => setWsStatus({ ok: false, text: "Reconnecting…" }),
    onMessage: (msg) => {
      if (msg.type === "host:welcome") {
        renderDevices(msg.clients || []);
        setAudioInfo(msg.currentAudio);
        playback = msg.playback || playback;
      }
      if (msg.type === "host:clients") renderDevices(msg.clients || []);
      if (msg.type === "audio:available") setAudioInfo(msg.audio);
      if (msg.type === "playback:state") playback = msg.playback || playback;
      if (msg.type === "sync:pong") clock.onPong(msg);
    },
  });
  ws.start();
}

let hostTelemTimer = null;
function startHostTelemetry() {
  if (hostTelemTimer) clearInterval(hostTelemTimer);
  hostTelemTimer = setInterval(() => {
    if (!ws) return;
    const positionSec = engine.isReady ? engine.actualPositionSec() : 0;
    ws.send({
      type: "host:telemetry",
      offsetMs: clock.offsetMs,
      rttMs: clock.rttMs,
      jitterMs: clock.jitterMs,
      state: engine.isPlaying ? "playing" : engine.isReady ? "ready" : "host",
      positionSec,
      driftSec: engine.lastDriftSec || 0,
    });
  }, 700);
}

function sendCommand(command, { positionSec } = {}) {
  const atServerTimeMs = Date.now() + leadTimeMs;
  const payload = { type: "host:command", command, atServerTimeMs };
  // Only include position when we explicitly want it (restart/seek behavior).
  if (Number.isFinite(positionSec)) payload.positionSec = positionSec;
  ws.send(payload);

  // Optional local preview on host itself:
  if (command === "play") {
    try {
      const pos = Number.isFinite(positionSec) ? positionSec : playback?.positionSec || 0;
      engine.schedulePlayAt({ atServerTimeMs, positionSec: pos });
    } catch {}
  } else if (command === "pause") {
    try {
      engine.schedulePauseAt({ atServerTimeMs });
    } catch {}
  } else if (command === "restart") {
    try {
      engine.scheduleRestartAt({ atServerTimeMs });
    } catch {}
  }
}

async function uploadAudio(file) {
  el.uploadText.textContent = "Uploading…";
  const fd = new FormData();
  fd.append("audio", file);
  const res = await fetch("/api/upload", { method: "POST", body: fd });
  if (!res.ok) {
    el.uploadText.textContent = `Upload failed (${res.status}).`;
    return;
  }
  const json = await res.json();
  el.uploadText.textContent = "Uploaded.";
  setAudioInfo(json.audio);

  // Load into host preview engine as well (so host can hear).
  try {
    const ab = await (await fetch(json.audio.url, { cache: "no-store" })).arrayBuffer();
    await engine.loadArrayBuffer(ab);
  } catch {
    // ignore
  }
}

// ----- UI wiring -----
el.btnCopy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(session.joinUrl);
    el.btnCopy.textContent = "Copied!";
    setTimeout(() => (el.btnCopy.textContent = "Copy join link"), 900);
  } catch {
    // Fallback: select text by prompting.
    window.prompt("Copy join link:", session.joinUrl);
  }
});

el.btnEnableAudio.addEventListener("click", async () => {
  await engine.ensureAudioContext();
  el.btnEnableAudio.textContent = "Audio Enabled";
  el.btnEnableAudio.disabled = true;
});

el.btnUpload.addEventListener("click", () => {
  const file = el.fileAudio.files?.[0];
  if (!file) return;
  uploadAudio(file);
});

el.btnPlay.addEventListener("click", () => sendCommand("play"));
el.btnPause.addEventListener("click", () => sendCommand("pause"));
el.btnRestart.addEventListener("click", () => sendCommand("restart", { positionSec: 0 }));
el.btnResync.addEventListener("click", () => sendCommand("resync"));

// ----- Boot -----
await loadSession();
connectWs();

