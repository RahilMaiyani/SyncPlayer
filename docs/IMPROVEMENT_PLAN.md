# SyncPlayer improvement plan

## Completed in this pass

1. **Agent workflow:** add a `/test-sync-player` code-review skill plus focused sync and responsive-UI skills.
2. **Clock and playback timing:** use a monotonic epoch clock, avoid startup wall-clock jumps, align AudioContext scheduling with estimated output latency, and keep audible-position telemetry consistent with the scheduled server timeline.
3. **Dependency maintenance:** update Express and Multer to supported releases, refresh the lockfile, and resolve the reported WebSocket dependency advisory.
4. **Responsive product UI:** replace the animated glass styling with a restrained tool interface, improve small-screen layouts and touch targets, and keep device diagnostics usable on phones.
5. **Review and verification:** inspect modified behavior, run available static checks, and document any remaining limits.

## Follow-up validation

- Run a multi-device metronome test on the target laptop and phones, using wired/known audio outputs where possible. Browser output latency, Bluetooth buffering, power management, and Wi-Fi congestion vary by device and cannot be made identical by a software change alone.
- Compare repeated start skew and drift telemetry over several minutes; tune latency handling only from measurements on representative hardware.
- Add automated clock/command state tests and a browser-level responsive smoke test when a test framework is selected.

## Later opportunities

- Add reconnect/session lifecycle tests before introducing persistence or multiple concurrent sessions.
- Consider streaming instead of whole-file decode for large tracks, after validating codecs and browser support across target devices.
- Add explicit operational limits and upload error messages for disk capacity and unsupported audio formats.
