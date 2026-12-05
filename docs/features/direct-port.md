# Feature — direct ports between processes

状态：已发布 `1.4.0`（npm，2026-12-05），T1–T17 实机 17/17 通过 · Ral confirmed development 2026-12-04 18:40 · Target version `1.4.0`

Design (the contract): `overmind/areas/agent-runtime/xpc/direct-port.html` (#0–#6). This doc restates it as
requirements and records the wire details the design left open.

## Intent

Every `send()` / `broadcast()` crosses the main process today: main decodes each payload and encodes it again.
A handler or subscription that declares `{ direct: true }` lets the second and later calls go over a
`MessageChannelMain` port between the two processes, so main no longer touches the data. Caller code does not
change (`send` / emitter).

## Requirements

| # | Requirement |
|---|---|
| R1 | Opt in: `handle(name, fn, { direct: true })`, `subscribe(name, cb, { direct: true })` in preload/renderer and utility; class handlers `super({ direct: true })` (`XpcPreloadHandler`, `XpcRendererHandler`, `XpcUtilityProcessHandler`). |
| R2 | The first call goes through main as in 1.3.1. While forwarding it, main creates **one** port for the (caller, owner) pair if none exists (preload: `webContents.postMessage`, utility: over its existing port with `postMessage(msg, [port])`) and pushes `__xpc_route__ { handleName, peer }` to the caller. Later calls go direct. |
| R3 | A caller goes direct only when it has a route for the name, holds the port to that peer, and has **no** call to that name still pending through main. |
| R4 | The owner answers a direct call with `{ id, ret }`, or `{ id, miss: true }` without running anything when it no longer serves the name direct (overwritten, removed, ownership moved). On a miss the caller drops the route and re-sends the same call through main: it runs exactly once. A direct call that reaches the old owner **before** main's stop notice still runs there, once (no synchronous step exists between main and the old owner). Main confirms a direct owner with `{ handleName, peer: null, serve: true }` after every registration, so a stop that raced the owner registering again cannot leave the name unserved; the same owner registering again hands the route back to callers that lost it after a miss. |
| R5 | Not found, peer gone, handler throws → `null`, direct and through main alike. A pending direct call whose peer leaves resolves `null`. |
| R6 | Peer leaves (utility exit / kill, renderer destroyed or crashed, new preload session = reload, or navigation to a page that loads the xpc preload): main sends `__xpc_peer_gone__ { peer }` to every process paired with it and forgets its pairs, routes, direct names and direct subscriptions. The receiver closes the port, drops routes to that peer and settles its pending calls with `null`. |
| R7 | Overwrite: a later registration of a name (any layer, including `xpcMain.handle`) withdraws every route to the old owner (`__xpc_route__ { handleName, peer: null }` to holders) and tells the old direct owner to stop serving it (same message). |
| R8 | `openBroadcast(name)` (utility and preload/renderer) resolves `{ send, close }` after the ports to the current direct subscribers have arrived. `send` posts to direct subscribers over their ports and to everyone else through main, each subscriber exactly once. |
| R9 | `xpcCenter.getStats()` → `{ direct, relayed, relayedBroadcasts, ports, routes, peers, directNames }`; `xpcRenderer.getStats()` / `xpcUtilityProcess.getStats()` → `{ ports, routes, pending, viaMainPending, streams }`. |
| R10 | `xpcCenter.init({ direct: false })`: no hello listener, no ports, no routes — the 1.3.1 path. Default is on. |
| R11 | B1: `XpcUtilityProcessHandler`, `createXpcUtilityProcessEmitter` exported from `electron-xpc/utilityProcess`. |

## Hard constraints (Ral 2026-12-04)

**No regression.** A handler or subscription without `direct` produces the same messages as 1.3.1 (checked
against a wire log recorded from the 1.3.1 build, `test/fixtures/wire-1.3.1.json`). Mixed versions fall back to
main: an old preload / utility never sends `__xpc_hello__`, so main never pairs it; an old main never answers, so
a new process never gets a port. Main-process handlers never go direct; `getXpcCaller` / `isMainFrameCaller` are
unchanged. Only the main frame's preload takes part (`process.isMainFrame` in preload, the event's frame ids
against `webContents.mainFrame` in main).

**No leaks, no conflicts.**

| Item | Rule |
|---|---|
| preload listeners | exactly 3 new fixed channels (`__xpc_port__`, `__xpc_route__`, `__xpc_peer_gone__`), registered once at module load behind a flag; `handle` / `removeHandle` refuse those three names, so `removeAllListeners` can never strip them |
| utility listeners | none new on the main port: the existing `message` listener recognises the new types |
| direct ports | preload: `port.onmessage = …` (assignment). Utility: Electron's `MessagePortMain` has no `onmessage`, so a fresh port gets exactly one `on('message')` when it arrives. On leave: listener cleared, `close()`, removed from the table |
| pending direct calls | indexed by id and by peer; deleted on result, all resolved `null` on peer leave |
| pairs | one per process pair, keyed by the sorted pair of peer keys — two processes calling each other for the first time at once still get one port |
| peer keys | `r:<webContentsId>#<session>` / `u:<portId>`. A reload changes the key, so a late `peer_gone` for the old page can never close the new page's port |
| same name twice | `handle` overwrites (unchanged); `subscribe` overwrites with a warning (unchanged); overwrite withdraws routes (R7) |
| reserved names | a name starting with `__xpc_` cannot be registered direct: logged with `console.error`, refused |

## Wire additions

Existing messages keep their shape; the additions are new messages or optional fields that only a new peer
sends and only a new main reads.

| Message | Direction | Content |
|---|---|---|
| `__xpc_hello__` | preload (ipc), utility (port) → main | `{ session, direct: 1 }` |
| `__xpc_register__` + `direct` | preload, utility → main | optional `direct: true`; absent = 1.3.1 |
| `__xpc_subscribe__` + `direct` | preload, utility → main | optional `direct: true` — the subscribe counterpart of the register field |
| `__xpc_port__` | main → preload (`webContents.postMessage`), utility (existing port, transfer) | `{ peer }` + one port |
| `__xpc_route__` | main → preload (`webContents.send`), utility (port) | `{ handleName, peer }` route; `{ handleName, peer: null }` withdraw / stop serving; `{ handleName, peer: null, broadcast: true }` = the subscriber set of an open stream changed, refresh it |
| `__xpc_peer_gone__` | main → preload, utility | `{ peer }` |
| `__xpc_broadcast__` + `skip` | preload, utility → main | optional `skip: [peerKey]` — only from an `openBroadcast` stream that already delivered to those subscribers directly |
| direct port: exec / finish / broadcast | process ↔ process | `{ id, handleName, params }` / `{ id, ret }` or `{ id, miss: true }` / `{ handleName, params }` — told apart by which of `id` / `handleName` are present |

`openBroadcast` asks main through the **existing** exec path, using two names main answers itself:
`__xpc_open_broadcast__ { handleName }` → `{ peers, others }` (pairs created before the reply), and
`__xpc_close_broadcast__ { handleName }`. An old main has no such handler and returns `null`, so the stream
falls back to plain `broadcast()`. `others: false` (every subscriber is direct) lets the stream skip main
entirely; a later subscriber makes main push the `broadcast: true` hint and the stream refreshes within one
round trip.

## Ordering

| Case | Guarantee |
|---|---|
| one caller, one name | never switches to direct while a call through main is pending (R3) |
| one caller → one owner, direct | port FIFO; the owner handles messages in arrival order |
| a stream to one subscriber | the stream starts sending to a subscriber directly only after a round trip through main (`__xpc_open_broadcast__`), so the messages it sent through main earlier have already been dispatched |
| miss | the re-sent call goes through main and may overtake other direct calls already in flight |
| overwrite in flight | a direct call sent before the caller's route was withdrawn runs on the old owner if it arrives before main's stop notice, on the new owner (through main) after it — once either way |

## Acceptance

| Check | Evidence |
|---|---|
| existing `test/callerContext.test.mjs`, `test/finishPayload.test.mjs` unchanged and green | command output |
| `test/directPort.test.mjs`, `test/directBroadcast.test.mjs`, `test/directScenarios.test.mjs`, `test/wireCompat.test.mjs` green (Electron stubbed, ports are `worker_threads` `MessageChannel`) | command output |
| every key case has a negative control: `test/support/mutants.mjs` breaks the built bundle one way at a time and the matching test file fails | runner output |
| `yarn build`, `npx tsc --noEmit` exit 0 | command output |
| T14–T17 direct cases in the harness | `yarn test:auto` 17/17, 2026-12-05 (xpc-012) |

## Not in scope

- Dozin / Cowork adoption (after the release, design #6).
- `removeHandle()` releasing main's registry (backlog B2) — a direct caller to a removed handler gets a miss and
  falls back to main, which behaves as 1.3.1.
- Per-call timeouts (B4).
- Ending a session when the main frame navigates to a page **without** the xpc preload (backlog B11).
