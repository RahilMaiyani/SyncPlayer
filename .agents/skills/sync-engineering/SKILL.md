---
name: sync-engineering
description: Diagnose or improve SyncPlayer's multi-device clock synchronization and scheduled audio playback.
---

# Sync and playback work

Keep server wall-clock timestamps as the shared protocol domain and use a monotonic browser clock for elapsed local time. Verify conversions between server milliseconds, `performance.now()`, and `AudioContext.currentTime`; do not compare values from those domains directly.

Trace each change through clock sampling, host command timestamping, server state/broadcast, client scheduling, pause/reconnect recovery, and telemetry. Account for output latency consistently: separate the scheduled context time from the estimated audible output time, and do not count the same latency twice. Preserve explicit user-gesture audio activation on mobile.

Treat sync quality as measurable rather than guaranteed. Report clock RTT/jitter, output-latency assumptions, and device/hardware-dependent limits. Prefer controlled metronome/loopback measurement before changing tuning constants. Check browser API support before relying on optional latency properties.
