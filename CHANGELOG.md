# Changelog

## 1.4.1 — 2026-12-18

- Fix: a utility process that exits on its own no longer gets its last messages run in main after the `exit` event.
  On exit main unregisters the process and closes its port; messages delivered afterwards are dropped; a call that
  was running when the child exited does not post its result to the closed port.
  ([issue](docs/issues/utility-exit-leaves-port-open.md))
- `kill()` / `exit` are idempotent in any order; `kill()` after exit returns `false` (as before) and never throws.
- A message a child posts right before `process.exit()` can now be dropped if main sees the exit first: wait for the reply
  (`await send(...)`) before exiting when it matters.
- No API, option or wire change. Fully compatible with 1.4.0 callers.

## 1.4.0 — 2026-12-05

- Direct ports between processes (`{ direct: true }`), `openBroadcast`, `getStats`, `xpcCenter.init({ direct: false })`,
  `XpcUtilityProcessHandler` / `createXpcUtilityProcessEmitter`. See README *Changes in 1.4.0*.

Older versions: README *Changes in …* sections.
