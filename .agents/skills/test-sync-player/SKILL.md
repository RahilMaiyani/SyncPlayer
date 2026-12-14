---
name: test-sync-player
description: Review SyncPlayer application code when asked to run /test-sync-player or explicitly requested to review the app.
---

# Review SyncPlayer

Perform a focused code review of the current working tree. Treat `/test-sync-player` as a review request, not as permission to modify code.

## Review focus

- Trace playback and clock changes end to end through `server.js`, `public/sync.js`, `public/audioEngine.js`, `public/mediaEngine.js`, and host/client handlers.
- Look for timing errors from inconsistent clock domains, command races, reconnect/recovery behavior, duplicate sources/timers, autoplay handling, and misleading telemetry.
- Check upload lifecycle, path/range handling, message role checks, and state consistency.
- Review host and client UI at narrow and wide viewport widths, including focus visibility, touch targets, overflow, labels, and status communication.
- Check dependency/API changes against `package.json` and the lockfile; report unavailable or unrun checks honestly.

## Findings

Report only actionable issues introduced or still present in the reviewed code. Order by severity. For each finding, include the file/line, the user-visible or operational impact, and a concise reproduction or reasoning path. Separate verified defects from risks that require hardware/browser validation. If no findings are present, summarize the areas reviewed and the checks performed. Do not make edits unless the user separately asks for fixes.
