# Issue — a renderer can take over names, call a utility's private handlers, and settle tasks it does not own

状态：已修复（xpc-014，2026-12-18，`1.4.2` 未发布）· Severity P1 · Found 2026-12-18 (agent-host step-7 reviews, reviews 7dd9c6e2 / 1bc7f2c2) · Affects `≤ 1.4.1`

Supersedes [renderer-register-overrides-main-handler.md](renderer-register-overrides-main-handler.md) (finding #1 there).

## Findings, reproduced on 1.4.1

| # | Defect | 1.4.1 evidence |
|---|---|---|
| 1 | Any renderer sending `__xpc_register__` takes over a name main or a utility registered; the library only logs "overwritten". Calls then reach the page, and the real handler (with its caller checks) never runs | unit `#1 …` red; harness T19: `main/echo answered by: expected "main", got "hijacked"` |
| 2 | Any renderer can call a utility's handlers (e.g. a flush or proxy handler meant for main), and the utility cannot tell who called | unit `#2 …` red; harness T20: caller `undefined`, the admin handler answered the page |
| 3 | `__xpc_finish__` is matched by task id only: any renderer settles any pending task — one forwarded to another renderer or to a utility — with a value of its choosing. Task ids are `<per-process prefix>-<counter>`, so a page that has seen one forwarded id can predict the rest | unit `#3 …` red; harness T21: `result main got for its call: expected "real", got "forged"` |

## Fix (1.4.2)

| # | Behaviour |
|---|---|
| 1 | A name main owns, or a live utility owns, is not taken over by a renderer or by another utility: the registration is refused and logged (`console.error`), the route and any direct routes stay. A utility refused because another live utility owns the name is kept waiting: when the owner leaves, the newest live waiting utility takes the name with its own options (review F1: "fork the replacement, then end the old one" keeps working). Unchanged: the same webContents or utility registering again; renderers overwriting renderers (windows are recreated with new ids and their old entries are never cleaned, backlog B3); a utility taking a renderer's name; `xpcMain.handle` taking any name; a new utility registering a name its exited predecessor owned |
| 2 | `getXpcCaller()` from `electron-xpc/utilityProcess`: `{ type: 'main' }`, `{ type: 'renderer', webContentsId, processId, frameId }`, `{ type: 'utility', portId }`, each with `via: 'main' \| 'direct'` (direct calls: the peer of the port). Opt-in `handle(name, fn, { mainOnly: true })` / `super({ mainOnly: true })`: only main may call it — main answers anyone else `null` without forwarding, the utility refuses too; a mainOnly handler is never direct |
| 3 | A finish settles a task only when it comes from the task's target: the renderer (webContents id) or utility (port id) main forwarded it to |

## Compatibility

No API removed, no required option. Wire: one optional field, `caller`, on main's forward to a utility (`{ type: 'exec', handleName, payload, caller }`); older utilities ignore it. A `mainOnly` registration adds `mainOnly: true` to `__xpc_register__`; plain registrations send what 1.3.1 sent. A utility on 1.4.2 with a main older than 1.4.2 gets `getXpcCaller() === undefined` and `mainOnly` is not enforced by main.

Consumer impact (what changes): a name registered in main cannot later move to a renderer or utility while main holds it (main has no unregister) — register it only where it runs. Two utilities registering one name: the first keeps it until it exits, then the newest live one gets it (1.4.1: the last registration won at once). Checked against Dozin dev/next `27cd7a7f4`: no name is registered in two process kinds (string names disjoint; the only shared class names are preload + renderer of one window, both "renderer", or main twice); Agent host restarts unregister the old port (exit, `forceKill` → `kill()`, `stop()` → `kill()`) before the next fork.

Known limits (not fixed):
- Between a utility's exit and its replacement registering, a name nobody was waiting for is free, so a renderer may claim it; the replacement then takes it back. Do not call a utility before it says it is ready (Dozin waits for `ready`). (review F2, P3)
- `xpcCenter.handleUtilityFinish(payload)` without a port id still settles any task, as in 1.4.1; createUtilityProcess always passes the port id. (review F4, P3)
- With a main older than 1.4.2, `mainOnly` is enforced by nobody for calls without a `caller` and `getXpcCaller()` is `undefined`.

## Verification

| Check | Proof |
|---|---|
| each finding fixed, unchanged paths unchanged | `test/rendererIsolation.test.mjs` 15/15; on the 1.4.1 build 12 of 15 red — green: the 2 "unchanged" cases and "a waiting claim does not outlive main taking the name" (main overwrote any name in 1.4.1 too) |
| each guard needed | mutants M27–M39 |
| no regression | every `test/*.test.mjs`; wireCompat shows hello and `caller` as the only additions |
| real Electron | harness 21/21 on 1.4.2 (after the review fix too); T19–T21 fail on 1.4.1; T1–T18 unchanged |
