# Delivery plan

## Current sprint — renderer isolation (`1.4.2`, not published)

| Task | Scope | depends-on | Status |
|---|---|---|---|
| [xpc-014](tasks/xpc-014.md) | owners protected, utility caller + `mainOnly`, finish only from the target | xpc-013 | done (local; publish waits on Ral) |

Issue: [../issues/renderer-isolation.md](../issues/renderer-isolation.md).

## Previous sprint — utility exit fix (`1.4.1`)

| Task | Scope | depends-on | Status |
|---|---|---|---|
| [xpc-013](tasks/xpc-013.md) | utility exit closes the port; nothing from a dead child runs in main | xpc-012 | done · published `1.4.1` |

Issue: [../issues/utility-exit-leaves-port-open.md](../issues/utility-exit-leaves-port-open.md). Ral approved the fix and the npm
publish on 2026-12-18 12:33.

## Previous sprint — direct ports (`1.4.0`)

Feature: [../features/direct-port.md](../features/direct-port.md) · design
`overmind/areas/agent-runtime/xpc/direct-port.html` · Ral confirmed development 2026-12-04 18:40

| Task | Scope | Requirement | depends-on | Status |
|---|---|---|---|---|
| [xpc-008](tasks/xpc-008.md) | main: sessions, pairs, routes, leave, switch, stats | R2 R5–R7 R9 R10 | — | done · [review](reviews/xpc-012-1.md) |
| [xpc-009](tasks/xpc-009.md) | preload direct client | R1 R3–R5 | xpc-008 | done · [review](reviews/xpc-012-1.md) |
| [xpc-010](tasks/xpc-010.md) | utility direct client, B1 | R1 R11 | xpc-009 | done · [review](reviews/xpc-012-1.md) |
| [xpc-011](tasks/xpc-011.md) | `openBroadcast`, direct subscribe | R8 | xpc-010 | done · [review](reviews/xpc-012-1.md) |
| [xpc-012](tasks/xpc-012.md) | tests, harness, READMEs, 1.4.0 | Acceptance | xpc-011 | done · [review](reviews/xpc-012-1.md) |

The five tasks change one control plane and share one test world, so they are developed in order on
`main` and verified together by one independent read-only review. Not done by the agent: the Electron
nothing. Harness T1–T17: 17/17 on 2026-12-05; published to npm the same day (Ral: 「发」).

## Previous sprint — caller context (`1.3.0`)

Feature: [../features/caller-context.md](../features/caller-context.md)

| Task | Scope | Requirement | depends-on | Status |
|---|---|---|---|---|
| [xpc-007](tasks/xpc-007.md) | main-process caller context | R1–R6 | — | in-progress — [review](reviews/xpc-007-1.md) · [re-verify](reviews/xpc-007-2.md) passed; T13 (Ral) open |

Publishing `1.3.0` to npm is Ral's call. Consumers (Dozin, Cowork) upgrade after the release.

## Previous sprint — utility process as a full XPC peer

Feature: [../features/utility-xpc-full-duplex.md](../features/utility-xpc-full-duplex.md) ·
Analysis: [analysis/utility-xpc.md](analysis/utility-xpc.md) · Target `1.2.0`

| Task | Scope | Requirement | depends-on | Status |
|---|---|---|---|---|
| [xpc-001](tasks/xpc-001.md) | toolchain | R5 | — | done |
| [xpc-002](tasks/xpc-002.md) | port identity | R2 R3 R4 | xpc-001 | done · [review](reviews/xpc-002-1.md) |
| [xpc-003](tasks/xpc-003.md) | utility egress | R1 | xpc-002 | done · [review](reviews/xpc-003-1.md) |
| [xpc-004](tasks/xpc-004.md) | port lifecycle | invariant 4/6 | xpc-003 | done · [review](reviews/xpc-004-1.md) |
| [xpc-005](tasks/xpc-005.md) | harness | R6 | xpc-004 | done · [static](reviews/xpc-005-1.md) · [functional](reviews/xpc-005-2.md) |
| [xpc-006](tasks/xpc-006.md) | published docs | consistency | xpc-005 | done · [review](reviews/xpc-006-1.md) |

xpc-001–004 are gated on `yarn typecheck` + `yarn build` + source review. Functional evidence for
R1–R4 (the T1–T12 matrix) arrives with xpc-005 and is **not** claimed before then.

**Sprint complete — all six tasks `done`.** The T1–T12 matrix went green 12/12, run by Ral on
2026-08-20 ([review](reviews/xpc-005-2.md)), so R1–R6 all have runtime evidence and the published
READMEs describe measured behavior ([review](reviews/xpc-006-1.md)). `package.json` is at `1.2.0`.

Remaining, and **not** part of any task: publishing to npm. That needs Ral's credentials and is his
call.

## Post-sprint, pre-release

Folded into the still-unpublished `1.2.0` (npm serves `1.1.0`), so no new version number:

| Change | Doc |
|---|---|
| `createUtilityProcess()` forwards all of Electron's `ForkOptions`; `stdio: 'pipe'` becomes an overridable default | [issue](../issues/create-utility-process-drops-fork-options.md) · [review](reviews/fork-options-1.md) |
| README utility-process usage expanded for agent reference: complete two-file example, options table, the "not native `fork()`" rule | same review |

Decided and **rejected** on 2026-08-20, recorded so they are not re-proposed without a new decision:
a public `attachUtilityProcess(child)` primitive, and an auto-attach monkey-patch of
`utilityProcess.fork` behind an `init()` flag. `createUtilityProcess()` stays the single entry point.

```text
xpc-001 ──► xpc-002 ──► xpc-003 ──► xpc-004 ──► xpc-005 ──► xpc-006
toolchain   identity     egress      lifecycle   harness     docs
```

Tasks execute **serially on the currently checked-out branch** (`main`). No branch or worktree
operation is part of this plan.

## Task lifecycle

```text
pending ── depends-on all done ──► ready ──► in-progress ──► done
                                                │
                                             blocked ──► fix ──► re-verify
```

Each task: develop → verify as a separate pass against the task's `verification` table, writing
`reviews/{id}-{seq}.md` → on pass, run the full check → mark `done`. Blocking findings go back to
develop; non-blocking findings go to [backlog.md](backlog.md).

## Full check

```bash
yarn typecheck   # tsc --noEmit
yarn build       # tsup, all four entries incl. DTS
```

Available only after xpc-001. Functional evidence for R1–R4 comes from the `test/` harness
(xpc-005), which is **launched by a human** — an agent does not start Electron on its own
initiative.

## Directory

```text
docs/plan/
├─ README.md          # this file — board and lifecycle
├─ analysis/          # planning input, never assigned to a develop agent
├─ tasks/             # one file per task, YAML frontmatter is the state
├─ reviews/           # {id}-{seq}.md, written by verify agents
└─ backlog.md         # non-blocking findings, deferred proposals
```
