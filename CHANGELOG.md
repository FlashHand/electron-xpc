# Changelog

## 1.4.2 — 2026-12-18 (not published)

Renderer isolation ([issue](docs/issues/renderer-isolation.md)):

- A name main owns, or a live utility owns, can no longer be taken over by a renderer or by another utility: the
  registration is refused and logged with `console.error`. Same-process re-registration, renderer over renderer, a utility
  or main taking a renderer's name, and a restarted utility taking its exited predecessor's names work as before. A utility
  refused because another live utility owns the name waits and takes it when that utility leaves (1.4.1: last registration won).
- Utility handlers can see their caller: `getXpcCaller()` from `electron-xpc/utilityProcess` returns
  `{ type: 'main' | 'renderer' | 'utility', via: 'main' | 'direct', … }`, or `undefined` outside a call or with an older main.
- `mainOnly` is enforced by main only from 1.4.2; with an older main the utility cannot tell callers apart.
- Opt-in `mainOnly: true` on `xpcUtilityProcess.handle` / `super({ mainOnly: true })`: only main may call the handler; anyone
  else gets `null` and it does not run. A mainOnly handler is never served over a direct port.
- A task is settled only by the process it was forwarded to: a forged `__xpc_finish__` from another renderer or utility is ignored.
- No API removed, no required option. Wire: an optional `caller` on main's forwards to a utility, `mainOnly: true` on a
  mainOnly registration; everything else as in 1.4.1.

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
