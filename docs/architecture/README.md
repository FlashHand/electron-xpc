# Architecture scope

## Purpose and boundary

`electron-xpc` gives every Electron process layer the **same three verbs** over one routing fabric:

| Verb | Shape | Semantics |
|---|---|---|
| `handle(name, fn)` | register | this process owns `name` and will answer invocations of it |
| `send(name, params)` | request/response, `await`-able | invoke whoever owns `name`, resolve with its return value |
| `broadcast(name, params)` / `subscribe(name, cb)` | fire-and-forget one-to-many | notify every subscriber of `name` except the sender |

The library owns **routing and transport**. It does not own serialization policy, schema validation,
retries, or timeouts. Anything not resolvable to an owner resolves to `null` — never a throw, never a
hang (see [Invariants](#invariants)).

## Relationship to other scopes

There is one scope. The four process layers are peers of each other, not layers of a stack:
`src/main/`, `src/preload/`, `src/renderer/`, `src/utilityProcess/`, with `src/shared/` holding the
wire types and the handler/emitter reflection helpers used by all four.

## Main concepts

| Term | Definition |
|---|---|
| `handleName` | Routing key. A free-form string, or `ClassName/methodName` when using the handler/emitter pattern |
| **Registry** | `handleName → owner`. Exactly one owner per `handleName`; a later `handle()` overwrites an earlier one, except that a name main or a live utility owns is not taken over by a renderer or another utility (1.4.2) |
| **Subscribers** | `handleName → owner[]`. Many subscribers per `handleName`, unlike the registry |
| **Task** | One in-flight `send()`, identified by an id unique within the *originating* process, parked on a semaphore until its result arrives |
| **portId** | Stable identity of one utility process's `MessagePort` pair, minted once at fork |
| **xpcCenter** | The single router. Lives only in the main process |

## Process layers

| Layer | Import path | Transport to router | Verbs |
|---|---|---|---|
| Main | `electron-xpc/main` | in-process call | handle · send · broadcast · subscribe |
| Preload | `electron-xpc/preload` | `ipcRenderer` ↔ `ipcMain` | handle · send · broadcast · subscribe |
| Renderer | `electron-xpc/renderer` | `window.xpcRenderer` bridge → preload → ipc | handle · send · broadcast · subscribe |
| Utility | `electron-xpc/utilityProcess` | `MessagePortMain` ↔ `parentPort` | handle · send · broadcast · subscribe |

```text
                          ┌──────────────────────────────┐
   Renderer ──bridge──►   │      Main process            │
   Preload  ──ipc─────►   │  ┌────────────────────────┐  │
                          │  │      xpcCenter         │  │
   Utility A ─port────►   │  │  registry              │  │
   Utility B ─port────►   │  │  subscribers           │  │
                          │  │  pendingTasks          │  │
                          │  │  ports: portId → port  │  │
                          │  └────────────────────────┘  │
                          │        xpcMain (local)       │
                          └──────────────────────────────┘
```

`xpcCenter` is the only router, which is what makes one flat `handleName` namespace work across all
layers. Up to 1.3.1 **every** message crossed the main process. Since 1.4.0 a handler or subscription
that declares `{ direct: true }` is reached over a **direct port** between the two processes after the
first call — main still decides who owns a name and creates the port, but no longer carries the data
(see [Routing: direct ports](#routing-direct-ports-140)). Everything without `direct` routes as before.

## Ownership and state

| State | Owner | Lifetime |
|---|---|---|
| `registry` (`handleName → owner`) | `xpcCenter` (main) | until overwritten, or owner disappears |
| `subscribers` (`handleName → owner[]`) | `xpcCenter` (main) | until owner disappears |
| `pendingTasks` (`taskId → XpcTask`) | `xpcCenter` (main) for main/renderer/utility-targeted sends | until settled |
| `ports` (`portId → MessagePortMain`) | `xpcCenter` (main) | fork → child exit |
| local `handlers` map | each process | process lifetime |
| local `pendingTasks` map | preload (implicit, via `ipcRenderer.invoke`) and utility (explicit, semaphore) | until settled |
| `mainSubscriberCallbacks` | `xpcCenter` (main) | process lifetime |
| `sessions` (`webContentsId → peer key`), utility hello set | `xpcCenter` (main) | hello → reload / destroy / exit |
| `pairs` (sorted peer keys → pair), `directNames`, `routeHolders`, `directSubs`, `streamSenders` | `xpcCenter` (main) | until a side leaves, or overwrite |
| direct `ports` (`peer → port`), `routes` (`name → peer`), direct `pending`, `viaMainPending`, `streams` | each preload / utility (`XpcDirectClient`) | until the peer leaves |

`createUtilityProcess()` in the main process creates utility processes. Nothing else creates a
process. The router never creates a handler; it only records who claimed a name.

## Wire protocol

Constants are duplicated per layer as string literals rather than shared, because preload/renderer
bundles must not pull in main-process code. Values are the contract.

| Constant | Value | Direction | Transport |
|---|---|---|---|
| `XPC_REGISTER` | `__xpc_register__` | renderer→main, utility→main | claim ownership of a `handleName` |
| `XPC_EXEC` | `__xpc_exec__` | renderer→main (`invoke`), utility→main (port) | request invocation |
| *forward* | `exec` | main→utility (port) | forwarded invocation |
| *forward* | `<handleName>` | main→renderer (`webContents.send`) | forwarded invocation |
| `XPC_FINISH` | `__xpc_finish__` | renderer→main, utility↔main | deliver a task result: `id`, `handleName`, `ret` — never the request `params` ([issue](../issues/finish-echoes-params.md)) |
| `XPC_SUBSCRIBE` | `__xpc_subscribe__` | renderer→main, utility→main | add self as subscriber |
| `XPC_BROADCAST` | `__xpc_broadcast__` | renderer→main, utility→main | ask the router to fan out |
| `XPC_BROADCAST_DISPATCH` | `__xpc_broadcast_dispatch__` | main→renderer, main→utility | fan-out delivery |
| *forward* + `caller` (1.4.2) | `exec` | main→utility (port) | optional `caller`: `{type:'main'}` / `{type:'renderer', webContentsId, processId, frameId}` / `{type:'utility', portId}`; read with the utility's `getXpcCaller()` |
| `XPC_HELLO` (1.4.0) | `__xpc_hello__` | preload→main (ipc), utility→main (port) | `{ session, direct: 1 }`: this process supports direct ports |
| `XPC_PORT` (1.4.0) | `__xpc_port__` | main→preload (`webContents.postMessage`), main→utility (port transfer) | `{ peer }` + one port |
| `XPC_ROUTE` (1.4.0) | `__xpc_route__` | main→preload, main→utility | `{ handleName, peer }` / `{ handleName, peer: null }` / `{ handleName, peer: null, broadcast: true }` |
| `XPC_PEER_GONE` (1.4.0) | `__xpc_peer_gone__` | main→preload, main→utility | `{ peer }` |

Optional fields added in 1.4.0, sent only by a 1.4.0 preload / utility: `direct: true` on
`__xpc_register__` and `__xpc_subscribe__`; `skip: [peer]` on `__xpc_broadcast__` from an
`openBroadcast` stream. Without them every message is byte-for-byte 1.3.1
(`test/wireCompat.test.mjs` against `test/fixtures/wire-1.3.1.json`).

Two deliberate asymmetries, kept because they are load-bearing and changing them would be a
breaking wire change for no behavioral gain:

1. **Main→utility forward uses the literal `exec`, not `__xpc_exec__`.** The two names encode
   direction on a single bidirectional port: `__xpc_exec__` always means *utility is asking*, `exec`
   always means *main is asking*.
2. **`XPC_FINISH` flows both ways on the utility port.** Disambiguation is by id namespace: each
   side looks the id up only in *its own* `pendingTasks` map. A main-minted exec id never appears in
   the utility's map and vice versa, so a wrong-direction lookup is a miss and a no-op.

## Routing: `send()`

`xpcCenter.execAs(caller, handleName, params)` is the single routing decision point for every `send()` from
every layer; `xpcCenter.exec(handleName, params)` is `execAs` with the caller `main` (see *Caller context*).

```text
execAs(caller, handleName, params)
   │
   ├─ registry has no entry ──────────────────────────► resolve null
   │
   ├─ owner.type === 'main'    ─► call local handler ─► resolve its return
   │
   ├─ owner.type === 'renderer'─► webContents.send(handleName, payload)
   │                              park task on semaphore
   │                              ◄── ipc __xpc_finish__ ── unblock ─► resolve ret
   │
   └─ owner.type === 'port'    ─► port.postMessage({type:'exec', payload})
                                  park task on semaphore
                                  ◄── port __xpc_finish__ ─ unblock ─► resolve ret
```

Because the caller's transport into `exec` is independent of the target's transport out of it, all
sixteen sender×receiver combinations reduce to *caller transport* × *the table above*. The utility
sender path is the one that must reach `exec`:

```text
utility.send(name)                main process                     owner of `name`
    │                                  │                                 │
    │  port __xpc_exec__ ──────────────►                                  │
    │  [park on local semaphore]        │ xpcCenter.execAs(…, name, …)    │
    │                                   ├─ main / renderer / port ───────►│
    │                                   │◄──────────── result ────────────┤
    │  ◄── port __xpc_finish__ ─────────┤ (replies with the utility's
    │      { id: <utility task id> }    │  ORIGINAL task id, not exec's)
    │  [unblock] ─► resolve ret         │
```

The reply must carry the utility's original task id. `exec()` mints its own id internally for the
downstream leg; those two ids are different and must not be confused.

## Routing: direct ports (1.4.0)

Feature: [../features/direct-port.md](../features/direct-port.md). Peer keys: `r:<webContentsId>#<session>`
(main frame preload, session minted per load) and `u:<portId>`.

```text
A (caller)                       main xpcCenter                           B (owner)
  │ __xpc_hello__ {session} ─────►│◄──── __xpc_hello__ ──────────────────────│
  │                               │◄──── __xpc_register__ {name, direct} ───│
  │ send(name) through main ─────►│ execAs: owner is B and name is direct,  │
  │                               │ A is a hello'd main frame / utility:    │
  │◄─ __xpc_port__ {peer:B} + p1 ─┤ one MessageChannelMain per pair  ──────►│ p2 + {peer:A}
  │◄─ __xpc_route__ {name → B} ───┤ forward as 1.3.1 ──────────────────────►│
  │◄──────── result ──────────────┤◄────────────── result ──────────────────│
  │ send(name) ═══════════ port: {id, handleName, params} ═════════════════►│
  │◄══════════════════════ port: {id, ret} | {id, miss:true} ═══════════════│
```

| Decision point | Rule |
|---|---|
| caller goes direct | route for the name **and** port to that peer **and** no call to that name pending through main |
| main pushes a route | direct enabled · name registered direct by its current owner · caller hello'd (renderer: main frame) · caller ≠ owner · not pushed to this caller already |
| miss | owner answers `{ id, miss: true }` without running; caller drops the route and re-sends through main |
| overwrite | any later registration withdraws routes (`route null` to every holder) and tells the old direct owner to stop serving |
| peer leaves | `__xpc_peer_gone__` to its partners; partners close the port, drop routes, settle pending with `null` |
| `init({ direct: false })` | no hello listener: no session is recorded, so nothing is ever paired |

Streams: `openBroadcast(name)` calls the main-answered names `__xpc_open_broadcast__` /
`__xpc_close_broadcast__` over the existing exec path. Main pairs the sender with every direct subscriber
and replies `{ peers, others }`; the stream then posts to those peers directly and sends one
`__xpc_broadcast__ { handleName, params, skip: peers }` through main only when `others` is true. A
subscribe that changes an open stream's audience makes main push `{ handleName, peer: null, broadcast: true }`
to the stream's sender, which refreshes.

## Routing: `broadcast()` / `subscribe()`

`subscribe()` appends `{type, id}` to `subscribers[handleName]`. It **must not** write to the
registry — subscribing is not owning.

`broadcast(handleName, params, sender)` walks `subscribers[handleName]`, skips the entry equal to
`sender`, and delivers to each remaining subscriber over that subscriber's own transport.

| Sender | Receives | Does not receive |
|---|---|---|
| Main | all subscribed renderers + all subscribed utility processes | itself |
| Renderer | main (if subscribed) + all *other* subscribed renderers + all subscribed utility processes | itself |
| Utility | main (if subscribed) + all subscribed renderers + all *other* subscribed utility processes | itself |

Self-exclusion is identity comparison on `{type, id}`. For a utility sender this requires a
**stable** portId across `subscribe()` and `broadcast()` — see below.

## Port identity

One utility process = one `MessageChannelMain` pair = **one portId, minted once at fork**, before
`port.start()`. The portId is the utility's identity for the registry, for subscriber entries, and
for lifecycle cleanup.

```text
createUtilityProcess()
  new MessageChannelMain()  →  port1 (given to child), port2 (kept in main)
  portId = xpcCenter.registerPort(port2)          ← minted exactly once
  child.postMessage({type:'xpc:init'}, [port1])
  port2.start()

  on __xpc_register__(name)  → registry[name] = {type:'port', id: portId}
  on __xpc_subscribe__(name) → subscribers[name] += {type:'port', id: portId}   (registry untouched)
  on __xpc_broadcast__(p)    → broadcast(p.handleName, p.params, {type:'port', id: portId})
  on __xpc_exec__(p)         → exec(p.handleName, p.params) → reply __xpc_finish__ with p.id
  on child exit              → xpcCenter.unregisterPort(portId)
```

Deriving portId from a *handler registration* instead would make a utility's identity depend on
whether it happens to own any handler, and would mint a fresh id per handler. Both break
self-exclusion and broadcast. See
[issues/utility-subscribe-hijacks-handler-registry.md](../issues/utility-subscribe-hijacks-handler-registry.md).

## Lifecycle

| Event | Required effect |
|---|---|
| Utility registers handler | registry entry points at its portId |
| Utility subscribes | subscriber entry appended; registry untouched |
| Utility exits or is killed | port closed (exit too, since 1.4.1) and removed; nothing it posted runs in main afterwards; every registry entry and subscriber entry for that portId removed; every pending task targeting that portId settled with `null`; its direct pairs, routes and names dropped and `__xpc_peer_gone__` sent to its partners |
| Preload hello with a new session (reload, navigation), renderer destroyed or crashed | the old peer key leaves: pairs, routes, direct names and direct subscriptions dropped, `__xpc_peer_gone__` to partners. Registry and subscriber entries keyed by webContentsId stay as in 1.3.1 |
| `handle()` on an already-owned name | ownership transfers to the new claimant (logged) — unless main or another live utility owns it and the claimant is a renderer or utility: refused, logged (1.4.2). A utility refused because another utility owns the name waits: when the owner leaves, the newest live waiting utility takes the name |
| Renderer destroyed | *not currently cleaned up* — see [plan/backlog.md](../plan/backlog.md) |

## Caller context (main-process handlers)

Since `1.3.0` ([feature](../features/caller-context.md)). `xpcCenter.execAs(caller, handleName, params)` runs a
**main-process** handler inside an `AsyncLocalStorage` context holding its caller; `getXpcCaller()` reads it.
`caller` is a required argument, so a new entry point cannot silently default to the most trusted value.

| Entry | Caller |
|---|---|
| `ipcMain.handle(__xpc_exec__)` (renderer `send`) | `createRendererCaller(event)`: `{ type: 'renderer', webContents: event.sender, frame: event.senderFrame ?? null, processId: event.processId, frameId: event.frameId, origin, url }` — ids, origin and url copied on arrival |
| `xpcMain.send()` → `xpcCenter.exec()` | `{ type: 'main' }` |
| a utility process's `__xpc_exec__` on its port | `{ type: 'utility', portId }` (the fork-time id) |

`isMainFrameCaller` compares the recorded `processId` + `frameId` with `webContents.mainFrame` and never reads the
live `frame`: Electron keeps one `WebFrameMain` per frame and moves it to the new document on a cross-origin
navigation, and throws on access once the render frame is disposed.

Calls forwarded to a renderer handler carry no caller. Since 1.4.2 a call forwarded to a utility carries an optional
`caller` (ids only), which the utility reads with its own `getXpcCaller()`; older utilities ignore it.

## Public API surface

| Entry point | Exports |
|---|---|
| `electron-xpc/main` | `xpcCenter`, `xpcMain`, `createUtilityProcess`, `XpcTask`, `XpcMainHandler`, `getXpcCaller`, `isMainFrameCaller`, `createXpcMainEmitter`, `xpcIgnore`, types (incl. `XpcCaller`) |
| `electron-xpc/preload` | `xpcRenderer` (auto-exposed to `window`), `xpcHandlers`, `XpcPreloadHandler`, `createXpcPreloadEmitter`, `xpcIgnore`, types |
| `electron-xpc/renderer` | `xpcRenderer` (bridge reference), `XpcRendererHandler`, `createXpcRendererEmitter`, `xpcIgnore`, types |
| `electron-xpc/utilityProcess` | `xpcUtilityProcess`, `XpcUtilityProcessHandler`, `createXpcUtilityProcessEmitter`, `xpcIgnore`, types |

`xpcCenter.init(options?)` must be called once in the main process before any other layer is used;
`{ direct: false }` turns direct ports off. `xpcCenter.getStats()`, `xpcRenderer.getStats()` and
`xpcUtilityProcess.getStats()` report relayed counts and port / route / pending table sizes.

## Design decisions

| # | Decision | Rationale |
|---|---|---|
| D1 | One flat `handleName` namespace across all four layers | A caller never needs to know which process owns a name; targets can move between layers without touching callers |
| D2 | Unknown `handleName` resolves `null`, never throws | A `send()` to a not-yet-registered or already-gone target is normal during startup and shutdown |
| D3 | Semaphore-parked tasks rather than promise maps | Uniform with the rest of the author's `@rig-lib/semaphore`-based code and keeps `XpcTask` inspectable |
| D4 | Handler methods take 0 or 1 parameter | The wire carries a single `params` field; `XpcEmitterOf<T>` maps 2+ parameter methods to `never` so misuse is a compile error |
| D5 | Wire constants duplicated per layer, not shared | Prevents preload/renderer bundles from importing main-process modules |
| D6 | portId minted at fork, not at first handler registration | Identity must exist before the utility registers anything, otherwise broadcast-only utilities have no identity |
| D7 | Handler/emitter classes exist for all four layers | Utility added in 1.4.0 (backlog B1), needed for `super({ direct: true })` on a utility handler |
| D8 | Caller context via `AsyncLocalStorage`, read with `getXpcCaller()` — not an extra handler parameter | Keeps D4 (0 or 1 parameter) and every existing emitter type unchanged; a per-call store cannot leak between concurrent calls the way a "current caller" variable would |
| D9 | Direct calls park on promise resolvers, not semaphores | The direct client is shared by preload and utility; preload never loaded `@rig-lib/semaphore` and must not start to (sandboxed preloads) |
| D10 | Main creates ports, never a separate XPC hub process | Only main can create `MessageChannelMain`; one port per pair, created once |
| D11 | `openBroadcast` talks to main through main-answered exec names, not new message types | An old main answers `null` and the stream falls back to `broadcast()` with no wire change |

## Invariants

1. Exactly one owner per `handleName` in the registry.
2. `subscribe()` never mutates the registry.
3. A sender never receives its own broadcast.
4. Every `send()` settles: with the handler's return value, or with `null`. It never throws to the
   caller and never parks forever.
5. A task result is matched to its task by an id minted in the *originating* process.
6. Every route recorded for a utility process is removed when that process exits.
7. Subscribers receive the full `XpcPayload`; the user's data is `payload.params`.
8. At most one direct port per pair of processes; each port has exactly one listener.
9. A direct call runs at most once: a miss runs nothing and is re-sent through main.
10. Without `direct`, every message is the 1.3.1 message, plus the optional `caller` on main's forwards to a utility (1.4.2).
11. A task is settled only by the process it was forwarded to (1.4.2).
12. A utility handler registered `mainOnly` runs only for main (1.4.2).

Invariant 4 is the one the current implementation violates for the utility layer — see
[issues/](../issues/).

## Module index

| Module | Doc |
|---|---|
| Utility process layer | [utilityProcess.md](utilityProcess.md) |
| Main / preload / renderer layers | published `README.md` §Usage A / §Usage B |
