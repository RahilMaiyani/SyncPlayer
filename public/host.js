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
  btnMetronome: $("btnMetronome"),
  btnShowJoin: $("btnShowJoin"),
  joinDialog: $("joinDialog"),
  hostNote: $("hostNote"),
  devicesBody: $("devicesBody"),
  leadTime: $("leadTime"),
};

const leadTimeMs = 3000;
let playback = null;
let metronomeActive = false;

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

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function renderDevices(devices) {
  if (!devices?.length) {
    el.devicesBody.innerHTML = `<tr><td colspan="9" class="muted" style="text-align: center; padding: 24px;">No clients connected yet.</td></tr>`;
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
      const manualDelayMs = t?.manualDelayMs || 0;
      return `<tr>
        <td class="mono">${escapeHtml((d.name || "Client").slice(0, 22))}<div class="muted mono" style="font-size:12px">${escapeHtml(d.deviceId || "")}</div></td>
        <td class="mono">${t ? fmtMs(t.offsetMs) : "—"}</td>
        <td class="mono">${t ? fmtMs(t.rttMs) : "—"}</td>
        <td class="mono">${t ? fmtMs(t.jitterMs) : "—"}</td>
        <td class="mono">
          <div style="display:flex; align-items:center; gap: 4px;">
            <button class="primary" data-device-id="${escapeHtml(d.deviceId)}" data-delay="-10" aria-label="Decrease delay for ${escapeHtml(d.name || "Client")}">-</button>
            <span style="display:inline-block; width: 34px; text-align: center;">${manualDelayMs}</span>
            <button class="primary" data-device-id="${escapeHtml(d.deviceId)}" data-delay="10" aria-label="Increase delay for ${escapeHtml(d.name || "Client")}">+</button>
          </div>
        </td>
        <td class="mono">${stateText}</td>
        <td class="mono">${t ? (Number(t.positionSec).toFixed(2)) : "—"}</td>
        <td class="mono">${t ? (Number(t.driftSec).toFixed(3)) : "—"}</td>
        <td><div class="channel-picker compact" role="group" aria-label="Channel for ${escapeHtml(d.name || "device")}">${["left", "center", "right"].map((mode) => `<button class="channel-choice ${(t?.channelMode || "center") === mode ? "active" : ""}" data-device-id="${escapeHtml(d.deviceId)}" data-channel="${mode}">${mode === "center" ? "Stereo" : mode[0].toUpperCase() + mode.slice(1)}</button>`).join("")}</div></td>
        <td class="mono">${t ? fmtSince(t.updatedAt) : "—"}</td>
      </tr>`;
    })
    .join("");
}

el.devicesBody.addEventListener("click", (event) => {
  const channelButton = event.target.closest("button[data-channel][data-device-id]");
  if (channelButton) {
    ws?.send({ type: "host:channel_mode", targetDeviceId: channelButton.dataset.deviceId, channelMode: channelButton.dataset.channel });
    return;
  }
  const button = event.target.closest("button[data-device-id]");
  if (!button || !ws) return;
  ws.send({
    type: "host:adjust_delay",
    targetDeviceId: button.dataset.deviceId,
    delayMs: Number(button.dataset.delay),
  });
});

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
      if (msg.type === "sync:force") clock.burst({ count: 12, intervalMs: 90 });
      if (msg.type === "playback:metronome") {
        metronomeActive = Boolean(msg.active);
        el.btnMetronome.textContent = metronomeActive ? "Stop sync metronome" : "Start sync metronome";
        if (metronomeActive && engine.audioCtx?.state === "running") {
          let beatAt = Math.ceil((msg.atServerTimeMs || clock.nowServerMs() + 500) / 1000) * 1000;
          if (window.hostMetronomeTimer) clearInterval(window.hostMetronomeTimer);
          window.hostMetronomeTimer = setInterval(() => {
            while (beatAt < clock.nowServerMs() + 1800) {
              engine.scheduleClickAt(beatAt);
              beatAt += 1000;
            }
          }, 400);
        } else if (window.hostMetronomeTimer) {
          clearInterval(window.hostMetronomeTimer);
          window.hostMetronomeTimer = null;
        }
      }
      if (msg.type === "client:adjust_delay") {
        window.manualDelayMs += msg.delayMs;
        engine.setManualDelayMs?.(window.manualDelayMs);
      }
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
      state: engine.isPlaying ? "playing" : engine.isReady ? "ready" : "idle",
      positionSec,
      driftSec: engine.lastDriftSec || 0,
      manualDelayMs: window.manualDelayMs || 0,
    });
  }, 700);
}

window.manualDelayMs = 0;

function sendCommand(command, { positionSec } = {}) {
  const atServerTimeMs = clock.nowServerMs() + leadTimeMs;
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

function uploadAudio(file) {
  el.uploadText.textContent = "Preparing upload…";
  const fd = new FormData();
  fd.append("audio", file);

  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/upload");
  
  xhr.upload.addEventListener("progress", (evt) => {
    if (evt.lengthComputable) {
      const pct = Math.round((evt.loaded / evt.total) * 100);
      el.uploadText.textContent = `Uploading… ${pct}%`;
    }
  });

  xhr.addEventListener("load", async () => {
    if (xhr.status >= 200 && xhr.status < 300) {
      el.uploadText.textContent = "Uploaded successfully.";
      let json;
      try {
        json = JSON.parse(xhr.responseText);
      } catch (err) {
        el.uploadText.textContent = "Error parsing response.";
        return;
      }
      setAudioInfo(json.audio);
      
      // Load into host preview engine as well (so host can hear).
      try {
        el.uploadText.textContent = "Loading preview…";
        const ab = await (await fetch(json.audio.url, { cache: "no-store" })).arrayBuffer();
        await engine.loadArrayBuffer(ab);
        el.uploadText.textContent = "Ready to play.";
      } catch {
        el.uploadText.textContent = "Preview load failed.";
      }
    } else {
      el.uploadText.textContent = `Upload failed (${xhr.status}).`;
    }
  });

  xhr.addEventListener("error", () => {
    el.uploadText.textContent = "Network error during upload.";
  });

  xhr.send(fd);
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
el.btnShowJoin.addEventListener("click", () => el.joinDialog.showModal());
el.joinDialog.addEventListener("click", (event) => {
  if (event.target === el.joinDialog) el.joinDialog.close();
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
el.btnResync.addEventListener("click", () => {
  if (ws?.send({ type: "host:resync" })) el.hostNote.textContent = "Clock resync requested for connected devices.";
});
el.btnMetronome.addEventListener("click", () => {
  const nextActive = !metronomeActive;
  if (!ws?.send({ type: "host:metronome", active: nextActive, atServerTimeMs: clock.nowServerMs() + 1500 })) {
    el.hostNote.textContent = "Connect to the session before starting the sync metronome.";
    return;
  }
  metronomeActive = nextActive;
  el.btnMetronome.textContent = metronomeActive ? "Stop sync metronome" : "Start sync metronome";
  el.hostNote.textContent = metronomeActive ? "Sync metronome active on connected, audio-enabled devices." : "Sync metronome stopped.";
});

// ----- Boot -----
await loadSession();
el.joinDialog.showModal();
connectWs();

