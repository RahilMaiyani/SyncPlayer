# SyncPlayer

SyncPlayer is a local-network web app for synchronizing audio playback across a host and multiple phones or laptops. The host uploads one audio file and schedules playback commands; clients estimate the server clock offset and schedule playback against the same server timestamps.

## Requirements and startup

- Node.js 18 or newer
- Devices connected to the same Wi-Fi/LAN

```sh
npm install
npm start
```

Open `http://<host-LAN-IP>:3000/host` on the host computer. Clients join by scanning the QR code or opening the displayed join URL. Allow inbound TCP port 3000 through the host firewall. On iOS/Safari, each client must tap **Enable Audio** once because browsers gate audio playback behind a user gesture.

Set `PORT` to use a port other than 3000. The server selects the first non-internal IPv4 address it finds for the displayed LAN and join URLs.

## What happens at runtime

- Each server start creates a new random session ID. Session, connected-device, audio-selection, and playback state live only in server memory; restarting the server creates a new session.
- The host page fetches `/api/session`, uploads audio, and sends scheduled commands over WebSocket. Its optional audio preview is separate from client playback.
- Clients join at `/join/<sessionId>`, download and decode the current audio, synchronize clocks with NTP-style ping/pong samples, and schedule play/pause/restart using server timestamps.
- Commands are scheduled about 3 seconds ahead. The audio engine uses Web Audio and small playback-rate adjustments to manage drift. Per-device delay adjustments are local calibration offsets.
- The server retains only the current audio upload. A new upload replaces and removes the previous file. Uploads are limited to 50 MiB; audio downloads support HTTP byte ranges.
- The server is intended for a trusted local network. It has no user accounts, persistent database, or production-grade authorization model.

## Project map

| Path | Responsibility |
| --- | --- |
| `server.js` | Express HTTP routes, upload storage, in-memory session/playback state, WebSocket protocol and broadcasts |
| `public/host.html`, `public/host.js` | Host dashboard, upload, scheduled controls, device telemetry and optional preview |
| `public/client.html`, `public/client.js` | Client join UI, audio loading, scheduled commands, telemetry and calibration controls |
| `public/wsClient.js` | Browser WebSocket JSON wrapper and reconnect backoff |
| `public/sync.js` | Client clock offset, RTT and jitter estimation |
| `public/audioEngine.js` | Web Audio scheduling, pause/resume, metronome clicks and drift correction |
| `public/mediaEngine.js` | Alternate streaming engine prototype; the current client uses the buffer based `AudioEngine` |
| `public/style.css` | Shared host and client styles |
| `uploads/` | Runtime audio files; generated content, not application source |

## HTTP and WebSocket interface

- `GET /` redirects to `/host`; `GET /host` serves the host dashboard.
- `GET /join/:sessionId` serves the client page only for the current session.
- `GET /api/session` returns the session ID, join URL, QR data URL, server time, and current audio metadata.
- `POST /api/upload` accepts multipart field `audio` and broadcasts availability and reset playback state.
- `GET /api/audio/:audioId` serves the current upload with byte-range support.
- WebSocket clients connect at `/` with query parameters `role`, `sessionId`, `deviceId`, and `name`. The server handles clock sync, host commands, client/host telemetry, resync, metronome, and per-device delay messages.

The message handling and current payload details are implemented in `server.js`; keep browser and server changes aligned when editing this protocol.

## Development notes

`npm start` and `npm run dev` both run `node server.js`. There is currently no test, lint, or build script. The browser code uses native ES modules served directly from `public/`; no bundler is required. Keep runtime uploads and dependencies out of source changes. See [AGENTS.md](AGENTS.md) for repository guidance and [.agents/skills/syncplayer-project/SKILL.md](.agents/skills/syncplayer-project/SKILL.md) for architecture context.

Agent workflows are in `.agents/skills/`: use `test-sync-player` (or `/test-sync-player`) for a read-only code review, `sync-engineering` for timing work, and `responsive-ui` for interface reviews. The staged improvement and validation plan is in [docs/IMPROVEMENT_PLAN.md](docs/IMPROVEMENT_PLAN.md).

## Troubleshooting

- **Join URL does not work:** confirm both devices are on the same LAN and the host firewall allows inbound TCP on the configured port.
- **No audio on a phone:** tap **Enable Audio** and wait for download/decoding to finish before playback.
- **Playback is late or uneven:** run the host's sync test/metronome, inspect client RTT/jitter, and use the per-device delay controls for calibration.
- **Old join link fails after a restart:** use the newly generated URL; each process start gets a new session ID.
