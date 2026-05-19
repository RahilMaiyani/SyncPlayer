# SyncPlayer

Web-based multi-device synchronized audio playback over local Wi‑Fi.

## Features

- Host dashboard (Windows laptop) to upload audio and control playback
- Client join page (phones/laptops) via URL or QR code
- Timestamp-based synchronization using server time + client offset
- Scheduled **Play / Pause / Restart** (no “play immediately”)
- Drift correction using small `playbackRate` nudges
- Host UI shows connected devices + per-device offset/RTT/jitter/drift

## Project structure

- `server.js`: Express + WebSocket server, session + broadcast logic
- `public/host.html` + `public/host.js`: host dashboard
- `public/client.html` + `public/client.js`: client page
- `public/sync.js`: clock sync module (offset/RTT/jitter sampling)
- `public/audioEngine.js`: Web Audio scheduling + pause/resume + drift correction

## Run locally

1. Install Node.js (18+ recommended).
2. In this folder:

```bash
npm install
npm start
```

3. On the host laptop, open:
   - `http://<YOUR_LAN_IP>:3000/host`

4. Scan the QR code (or open the join URL) on client devices connected to the same Wi‑Fi.

## Notes / troubleshooting

- **Firewall**: allow inbound TCP on port `3000` for Node.js on Windows.
- **Safari/iOS**: client must tap **Enable Audio** once to allow playback.
- **Sync lead time**: commands schedule ~3000ms ahead to absorb Wi‑Fi jitter.

