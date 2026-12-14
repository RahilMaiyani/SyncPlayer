---
name: syncplayer-project
description: Understand and safely modify SyncPlayer, a LAN audio synchronization app built with Node.js, WebSockets, and browser Web Audio.
---

# SyncPlayer project context

## Runtime model

`server.js` starts one HTTP server on `0.0.0.0` using `PORT` (default 3000). At startup it chooses a LAN IPv4 address and creates a random session ID. Session state is process-local and contains one host socket, connected client sockets, current audio metadata, and authoritative playback state. A process restart invalidates old join links and loses session state.

The server serves `public/`, exposes HTTP endpoints, and attaches `ws` to the same HTTP server. There is no frontend framework or build pipeline. Browser files are native ES modules.

## Main flows

1. Host loads `/host` and fetches `/api/session` for the generated join URL, QR code, and current audio.
2. Host uploads multipart field `audio` to `/api/upload`. Multer saves a generated filename in `uploads/`; the server keeps only the latest upload, broadcasts `audio:available`, and resets playback to paused at zero.
3. Clients open `/join/:sessionId`, connect with WebSocket role/session/device/name parameters, and receive `client:welcome` with current playback/audio.
4. Host issues play/pause/restart commands about 3000 ms into the future. The server updates playback state and broadcasts commands to clients.
5. Browser clock sync exchanges `sync:ping`/`sync:pong` timestamps and estimates offset, RTT, jitter. `AudioEngine` converts server timestamps into Web Audio scheduling and applies bounded drift correction.
6. Host and clients report telemetry; host can request resync, toggle metronome calibration, and adjust an individual device's delay.

## Code map

- `server.js`: routes, upload lifecycle, byte-range audio response, WebSocket roles/messages, state broadcasts.
- `public/host.js`: host API/WebSocket client, command scheduling, device table and optional preview.
- `public/client.js`: join/session parsing, audio fetch/decode, client UI, command handling and telemetry.
- `public/wsClient.js`: JSON WebSocket wrapper with reconnect backoff.
- `public/sync.js`: NTP-style clock sample collection and smoothing.
- `public/audioEngine.js`: Web Audio buffer scheduling, pause/restart, metronome and drift control.
- `public/mediaEngine.js`: alternate streaming engine prototype; current client uses `AudioEngine`.
- `public/host.html`, `public/client.html`, `public/style.css`: UI structure and shared styling.

## Protocol invariants

- A valid current `sessionId` is required for the host and client WebSocket connections. The join page also rejects stale session IDs.
- Server `Date.now()` is the shared time authority. Browser code estimates server time as its high-resolution local clock plus `offsetMs`.
- Playback timing is represented by `atServerTimeMs`, `startedAtServerTimeMs`, and `positionSec`. Preserve late-command handling and the playback state sent to reconnecting clients.
- `resync` triggers a `sync:force` broadcast; it is not a playback command.
- `host:adjust_delay` is routed to a device; the browser stores/applies local delay. Telemetry includes clock, playback, and download state.
- Audio is addressed by an opaque generated audio ID, not by an original filename. Range responses are important for seeking/progressive media clients.

## Editing checklist

- Trace a message end-to-end across the browser sender, server handler/broadcast, and browser receiver before changing it.
- Keep in-memory state and welcome payloads consistent with live broadcasts.
- Preserve mobile browser audio activation requirements and avoid assuming autoplay is allowed.
- `npm start` and `npm run dev` run `node server.js`. No automated tests, lint command, or build script are configured; validate behavior manually when the task calls for it.
- Runtime uploads and `node_modules/` are not source files. Node.js 18+ is the documented runtime.
