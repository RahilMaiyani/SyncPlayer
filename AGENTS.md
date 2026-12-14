# Agent guidance

## Project shape

SyncPlayer is a small Node.js application: `server.js` owns the HTTP/WebSocket server and in-memory session, while native browser ES modules in `public/` implement the host and client. Read the relevant server and browser code before changing protocol behavior. The README describes startup, routes, and the main module map.

## Change practices

- Keep the implementation compatible with Node.js 18+ and native browser ES modules. There is no build step, test suite, or lint command currently configured.
- When changing WebSocket messages, update both sender and receiver paths and preserve reconnect/welcome state behavior.
- Playback commands use `atServerTimeMs`; preserve server-clock scheduling and client offset handling when touching synchronization.
- Treat `uploads/` and `node_modules/` as generated/runtime data. Do not commit their contents or edit them as source.
- Keep upload paths constrained to the generated filenames and retain the existing size limit and byte-range behavior unless the task explicitly changes them.
- Avoid adding dependencies or tooling for a small change when the platform APIs already cover it.
- Do not claim checks were run unless they were run. There are no configured automated checks at present.

## Useful commands

- `npm start` — run the server on `PORT` or port 3000.
- `npm run dev` — currently the same as `npm start`.

For focused architecture and protocol context, read `.agents/skills/syncplayer-project/SKILL.md`. Use `test-sync-player` for a read-only app review, `sync-engineering` for clock/playback changes, and `responsive-ui` for layout work.
