# Issue — a utility process that exits on its own keeps delivering its last messages to main

状态：已修复（xpc-013，2026-12-18，已发布 `1.4.1`）· Severity P1 · Found 2026-12-17 (agent-host evaluation round 6, PD14) · Affects `1.2.0`–`1.4.0` · Fixed in `1.4.1`

## Symptom

A utility process posts calls to main and then dies (crash, `process.exit`). Main gets the child's `exit`
event, yet afterwards still runs main-process handlers for calls the dead child posted: the evaluation measured
49 handler calls after `exit` in 1 of 3 runs. Work done for a process that is already gone, after its routes and
pending tasks were cleared — it can recreate state that `exit` just cleaned up.

## Root cause

`createUtilityProcess()` handles the two ways a child goes away differently (`src/main/xpcMain.helper.ts`, 1.4.0):

```ts
child.on('exit', () => {
  xpcCenter.unregisterPort(portId);        // routes, subscribers, pending tasks — but port2 stays open
});

const kill = (): boolean => {
  xpcCenter.unregisterPort(portId);
  port2.close();                           // only an explicit kill() closes the port
  return child.kill();
};
```

After a self-exit `port2` stays open and its `message` listener stays attached, so messages already queued in
main are still dispatched: `__xpc_exec__` runs `xpcCenter.execAs(...)` for a dead caller, `__xpc_register__`
re-registers a handler under a port id that no longer exists.

## Fix (1.4.1)

| Item | Behaviour |
|---|---|
| exit | unregister the port **and** close `port2`, once |
| messages after exit | the listener drops every message once the process is gone; an `__xpc_exec__` already running when the child exits does not post its result to the closed port |
| `kill()` after exit, `exit` after `kill()`, `kill()` twice | no-op on the port side, never throws; `kill()` still returns `child.kill()` (false once the process is gone) |
| pending tasks to the dead process | still resolve with `null` (unchanged, `unregisterPort`) |

## Compatibility (Ral 2026-12-18 「要兼容现在」)

No public API change, no new option, no message shape change. Consumers that call the returned `kill()` from
their own `exit` listener (Dozin does) keep working: that call is now a no-op on the port side.

## Verification

| Check | Proof |
|---|---|
| no handler run for a message delivered after `exit` | `test/utilityExit.test.mjs` (stubbed Electron, real `worker_threads` ports); negative control: the 1.4.0 exit handler makes it fail |
| kill / exit in any order, repeated, never throws | same file |
| pending task to the dead process resolves `null` | same file |
| real Electron: 20 forks that post 100 calls each and `process.exit(1)` while main is busy 300 ms after each fork → 0 handler runs after `exit` | harness T18 (`yarn test:auto`): 1.4.0 → 1200 of 2000 calls after exit (T18 FAIL), 1.4.1 → 0 (18/18) |
| windowless storm, `electron test/main.js --storm --runs=20 --count=500 --block=<ms>` | 1.4.0: block 0 → 175 late, 50 → 0, 300 → 9000 late of 10000; 1.4.1: 0 late in all, two runs each |
| no regression | every `test/*.test.mjs`, mutants, T1–T17 |
