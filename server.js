const path = require("path");
const fs = require("fs");
const os = require("os");
const http = require("http");
const crypto = require("crypto");

const express = require("express");
const multer = require("multer");
const QRCode = require("qrcode");
const WebSocket = require("ws");

/**
 * SyncPlayer server
 * - Express serves host/client pages and audio files
 * - WebSocket broadcasts timestamp-based commands + telemetry
 * - Clock sync: server acts as time authority (Date.now())
 */

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, "public");
const UPLOADS_DIR = path.join(__dirname, "uploads");

if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

function pickLanAddress() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const ni of nets[name] || []) {
      if (ni && ni.family === "IPv4" && !ni.internal) return ni.address;
    }
  }
  return "127.0.0.1";
}

function newId(prefix = "") {
  return prefix + crypto.randomBytes(8).toString("hex");
}

const sessionId = newId("sess_");
const lanIp = pickLanAddress();
const baseUrl = `http://${lanIp}:${PORT}`;
const joinUrl = `${baseUrl}/join/${encodeURIComponent(sessionId)}`;

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));
app.use(express.static(PUBLIC_DIR, { extensions: ["html"] }));

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || "").slice(0, 16);
      cb(null, `${Date.now()}_${newId("aud_")}${ext}`);
    },
  }),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB (local Wi‑Fi)
});

/** In-memory “current session state” */
const state = {
  sessionId,
  joinUrl,
  hostSocket: null,
  hostInfo: null, // { deviceId, name, connectedAt, lastSeenAt, telemetry }
  clients: new Map(), // ws -> { deviceId, name, connectedAt, lastSeenAt, telemetry }
  currentAudio: null, // { id, filename, originalName, mime, size, urlPath }
  playback: {
    status: "idle", // 'idle' | 'playing' | 'paused'
    startedAtServerTimeMs: 0,
    positionSec: 0
  }
};

app.get("/", (_req, res) => res.redirect("/host"));
app.get("/host", (_req, res) => res.sendFile(path.join(PUBLIC_DIR, "host.html")));
app.get("/join/:sessionId", (req, res) => {
  if (req.params.sessionId !== state.sessionId) return res.status(404).send("Invalid session.");
  return res.sendFile(path.join(PUBLIC_DIR, "client.html"));
});

app.get("/api/session", async (_req, res) => {
  const qrDataUrl = await QRCode.toDataURL(state.joinUrl, { margin: 1, scale: 6 });
  res.json({
    sessionId: state.sessionId,
    joinUrl: state.joinUrl,
    baseUrl,
    qrDataUrl,
    serverTimeMs: Date.now(),
    currentAudio: state.currentAudio
      ? {
          id: state.currentAudio.id,
          mime: state.currentAudio.mime,
          size: state.currentAudio.size,
          url: `${baseUrl}${state.currentAudio.urlPath}`,
          originalName: state.currentAudio.originalName,
        }
      : null,
  });
});

app.post("/api/upload", upload.single("audio"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Missing file field 'audio'." });

  const audioId = newId("audio_");
  const urlPath = `/api/audio/${encodeURIComponent(audioId)}`;

  // Clean up previous audio file from disk
  if (state.currentAudio && state.currentAudio.filename) {
    const oldPath = path.join(UPLOADS_DIR, state.currentAudio.filename);
    fs.unlink(oldPath, (err) => {
      if (err && err.code !== 'ENOENT') {
        console.error("Failed to delete old audio file:", err);
      }
    });
  }

  state.currentAudio = {
    id: audioId,
    filename: req.file.filename,
    originalName: req.file.originalname,
    mime: req.file.mimetype || "application/octet-stream",
    size: req.file.size,
    urlPath,
  };

  // Reset playback state when a new track is uploaded.
  state.playback = { status: "paused", startedAtServerTimeMs: 0, positionSec: 0 };

  broadcastToClients({
    type: "audio:available",
    serverTimeMs: Date.now(),
    audio: {
      id: state.currentAudio.id,
      mime: state.currentAudio.mime,
      size: state.currentAudio.size,
      url: `${baseUrl}${state.currentAudio.urlPath}`,
      originalName: state.currentAudio.originalName,
    },
  });
  broadcastToHost({
    type: "audio:available",
    serverTimeMs: Date.now(),
    audio: {
      id: state.currentAudio.id,
      mime: state.currentAudio.mime,
      size: state.currentAudio.size,
      url: `${baseUrl}${state.currentAudio.urlPath}`,
      originalName: state.currentAudio.originalName,
    },
  });
  broadcastToClients({ type: "playback:state", serverTimeMs: Date.now(), playback: state.playback });
  broadcastToHost({ type: "playback:state", serverTimeMs: Date.now(), playback: state.playback });

  res.json({
    ok: true,
    audio: {
      id: state.currentAudio.id,
      mime: state.currentAudio.mime,
      size: state.currentAudio.size,
      url: `${baseUrl}${state.currentAudio.urlPath}`,
      originalName: state.currentAudio.originalName,
    },
  });
});

app.get("/api/audio/:audioId", (req, res) => {
  if (!state.currentAudio || req.params.audioId !== state.currentAudio.id) {
    return res.status(404).send("No audio for this session.");
  }
  const filePath = path.join(UPLOADS_DIR, state.currentAudio.filename);
  if (!fs.existsSync(filePath)) return res.status(404).send("Audio file missing.");
  const stat = fs.statSync(filePath);
  const total = stat.size;

  // Range support is critical for large files and progressive playback:
  // phones can start without downloading the entire track.
  const range = req.headers.range;
  res.setHeader("Content-Type", state.currentAudio.mime);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", "no-store");

  if (!range) {
    res.setHeader("Content-Length", total);
    return fs.createReadStream(filePath).pipe(res);
  }

  const m = String(range).match(/bytes=(\d+)-(\d+)?/);
  if (!m) return res.status(416).end();

  const start = Number(m[1]);
  // Larger default chunk reduces request overhead (helps mobile buffering on big FLAC).
  const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024; // 4MB
  const end = m[2] ? Number(m[2]) : Math.min(total - 1, start + DEFAULT_CHUNK_BYTES - 1);

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end >= total || start > end) {
    return res.status(416).end();
  }

  const chunkSize = end - start + 1;
  res.status(206);
  res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
  res.setHeader("Content-Length", chunkSize);
  return fs.createReadStream(filePath, { start, end }).pipe(res);
});

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

function safeSend(ws, obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(obj));
}

function broadcastToClients(obj) {
  for (const [ws] of state.clients) safeSend(ws, obj);
}

function broadcastToHost(obj) {
  if (state.hostSocket) safeSend(state.hostSocket, obj);
}

function deviceListPayload() {
  const devices = [];
  if (state.hostInfo) {
    devices.push({
      deviceId: state.hostInfo.deviceId,
      name: state.hostInfo.name,
      connectedAt: state.hostInfo.connectedAt,
      lastSeenAt: state.hostInfo.lastSeenAt,
      telemetry: state.hostInfo.telemetry || null,
    });
  }
  for (const [, info] of state.clients) {
    devices.push({
      deviceId: info.deviceId,
      name: info.name,
      connectedAt: info.connectedAt,
      lastSeenAt: info.lastSeenAt,
      telemetry: info.telemetry || null,
    });
  }
  return devices.sort((a, b) => (a.connectedAt || 0) - (b.connectedAt || 0));
}

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, baseUrl);
  const role = (url.searchParams.get("role") || "client").toLowerCase();
  const sess = url.searchParams.get("sessionId") || "";
  const deviceId = url.searchParams.get("deviceId") || newId("dev_");
  const name = url.searchParams.get("name") || (role === "host" ? "Host" : "Client");

  if (sess !== state.sessionId) {
    safeSend(ws, { type: "error", message: "Invalid sessionId." });
    ws.close();
    return;
  }

  if (role === "host") {
    state.hostSocket = ws;
    const now = Date.now();
    state.hostInfo = {
      deviceId,
      name,
      connectedAt: now,
      lastSeenAt: now,
      telemetry: null,
    };
    safeSend(ws, {
      type: "host:welcome",
      sessionId: state.sessionId,
      joinUrl: state.joinUrl,
      serverTimeMs: Date.now(),
      clients: deviceListPayload(),
      playback: state.playback,
      currentAudio: state.currentAudio
        ? {
            id: state.currentAudio.id,
            mime: state.currentAudio.mime,
            size: state.currentAudio.size,
            url: `${baseUrl}${state.currentAudio.urlPath}`,
            originalName: state.currentAudio.originalName,
          }
        : null,
    });
  } else {
    const now = Date.now();
    state.clients.set(ws, {
      deviceId,
      name,
      connectedAt: now,
      lastSeenAt: now,
      telemetry: null,
    });

    safeSend(ws, {
      type: "client:welcome",
      deviceId,
      name,
      sessionId: state.sessionId,
      serverTimeMs: Date.now(),
      playback: state.playback,
      currentAudio: state.currentAudio
        ? {
            id: state.currentAudio.id,
            mime: state.currentAudio.mime,
            size: state.currentAudio.size,
            url: `${baseUrl}${state.currentAudio.urlPath}`,
            originalName: state.currentAudio.originalName,
          }
        : null,
    });
    broadcastToHost({ type: "host:clients", serverTimeMs: Date.now(), clients: deviceListPayload() });
  }

  ws.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }

    // ---- Clock synchronization ----
    // Client sends: { type:'sync:ping', seq, t0 }
    // Server replies: { type:'sync:pong', seq, t0, t1, t2 }
    // where:
    // - t0 = client send time (ms, Date.now on client)
    // - t1 = server receive time (ms, Date.now on server)
    // - t2 = server send time (ms, Date.now on server)
    if (msg.type === "sync:ping") {
      const t1 = Date.now();
      // Reply immediately; having both receive+send times lets the client use a more accurate offset estimate.
      safeSend(ws, { type: "sync:pong", seq: msg.seq, t0: msg.t0, t1, t2: Date.now() });
      return;
    }

    if (msg.type === "host:telemetry" && role === "host") {
      if (state.hostInfo) {
        state.hostInfo.lastSeenAt = Date.now();
        state.hostInfo.telemetry = {
          offsetMs: Number(msg.offsetMs || 0),
          rttMs: Number(msg.rttMs || 0),
          jitterMs: Number(msg.jitterMs || 0),
          state: String(msg.state || "host"),
          positionSec: Number(msg.positionSec || 0),
          driftSec: Number(msg.driftSec || 0),
          download: msg.download || null,
          updatedAt: Date.now(),
        };
      }
      broadcastToHost({ type: "host:clients", serverTimeMs: Date.now(), clients: deviceListPayload() });
      return;
    }

    if (msg.type === "client:telemetry" && role !== "host") {
      const info = state.clients.get(ws);
      if (info) {
        info.lastSeenAt = Date.now();
        info.telemetry = {
          offsetMs: Number(msg.offsetMs || 0),
          rttMs: Number(msg.rttMs || 0),
          jitterMs: Number(msg.jitterMs || 0),
          state: String(msg.state || "unknown"),
          positionSec: Number(msg.positionSec || 0),
          driftSec: Number(msg.driftSec || 0),
          download: msg.download || null,
          updatedAt: Date.now(),
        };
      }
      broadcastToHost({ type: "host:clients", serverTimeMs: Date.now(), clients: deviceListPayload() });
      return;
    }

    // ---- Timestamp-based playback commands ----
    // Host sends: { type:'host:command', command:'play'|'pause'|'restart', atServerTimeMs, positionSec? }
    if (msg.type === "host:command" && role === "host") {
      const command = String(msg.command || "");
      const atServerTimeMs = Number(msg.atServerTimeMs || 0);
      const hasPosition = Number.isFinite(msg.positionSec);
      let positionSec = hasPosition ? Number(msg.positionSec || 0) : 0;

      if (!["play", "pause", "restart", "resync"].includes(command)) return;
      if (!Number.isFinite(atServerTimeMs) || atServerTimeMs <= 0) return;

      if (command === "resync") {
        broadcastToClients({ type: "sync:force", serverTimeMs: Date.now() });
        return;
      }

      // Maintain authoritative playback state so reconnecting/sleeping clients can recover.
      if (command === "restart") {
        state.playback = { status: "playing", startedAtServerTimeMs: atServerTimeMs, positionSec: 0 };
        positionSec = 0;
      } else if (command === "play") {
        // If host didn't specify a position, resume from last known paused position.
        if (!hasPosition) positionSec = Number(state.playback.positionSec || 0);
        state.playback = { status: "playing", startedAtServerTimeMs: atServerTimeMs, positionSec };
      } else if (command === "pause") {
        // Estimate where we will be at pause time based on last play state.
        let pos = Number(state.playback.positionSec || 0);
        if (state.playback.status === "playing" && Number(state.playback.startedAtServerTimeMs || 0) > 0) {
          pos = pos + (atServerTimeMs - Number(state.playback.startedAtServerTimeMs)) / 1000;
        }
        state.playback = { status: "paused", startedAtServerTimeMs: 0, positionSec: Math.max(0, pos) };
        positionSec = Number(state.playback.positionSec);
      }

      broadcastToClients({
        type: "playback:command",
        command,
        serverTimeMs: Date.now(),
        atServerTimeMs,
        positionSec,
      });
      broadcastToClients({ type: "playback:state", serverTimeMs: Date.now(), playback: state.playback });
      broadcastToHost({ type: "playback:state", serverTimeMs: Date.now(), playback: state.playback });
      return;
    }

    if (msg.type === "host:metronome" && role === "host") {
      const active = Boolean(msg.active);
      const atServerTimeMs = Number(msg.atServerTimeMs) || Date.now() + 1500;
      const payload = { type: "playback:metronome", active, atServerTimeMs };
      broadcastToClients(payload);
      broadcastToHost(payload);
      return;
    }

    if (msg.type === "host:resync" && role === "host") {
      broadcastToClients({ type: "sync:force", serverTimeMs: Date.now() });
      safeSend(ws, { type: "sync:force", serverTimeMs: Date.now() });
      return;
    }

    if (msg.type === "host:adjust_delay" && role === "host") {
      const targetDeviceId = String(msg.targetDeviceId || "");
      const delayMs = Number(msg.delayMs || 0);

      if (state.hostInfo && state.hostInfo.deviceId === targetDeviceId) {
        if (state.hostSocket) safeSend(state.hostSocket, { type: "client:adjust_delay", delayMs });
        return;
      }

      for (const [clientWs, info] of state.clients.entries()) {
        if (info.deviceId === targetDeviceId) {
          safeSend(clientWs, { type: "client:adjust_delay", delayMs });
          break;
        }
      }
      return;
    }

    if (msg.type === "host:channel_mode" && role === "host") {
      const targetDeviceId = String(msg.targetDeviceId || "");
      const channelMode = ["left", "center", "right"].includes(msg.channelMode) ? msg.channelMode : "center";
      for (const [clientWs, info] of state.clients) {
        if (info.deviceId === targetDeviceId) safeSend(clientWs, { type: "client:channel_mode", channelMode });
      }
      if (state.hostInfo?.deviceId === targetDeviceId) safeSend(state.hostSocket, { type: "client:channel_mode", channelMode });
      return;
    }
  });

  ws.on("close", () => {
    if (role === "host") {
      if (state.hostSocket === ws) state.hostSocket = null;
      if (state.hostInfo && state.hostInfo.deviceId === deviceId) state.hostInfo = null;
      return;
    }
    state.clients.delete(ws);
    broadcastToHost({ type: "host:clients", serverTimeMs: Date.now(), clients: deviceListPayload() });
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("SyncPlayer running:");
  console.log(`- Host dashboard: ${baseUrl}/host`);
  console.log(`- Join URL:       ${joinUrl}`);
  console.log(`- Session ID:     ${sessionId}`);
});

