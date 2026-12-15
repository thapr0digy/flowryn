# Leader on herdr-core

- Status: partial
- Open: removing Herdr (phase 6) waits for a clean F2 liveness report (`bun scripts/hc-liveness.ts`, due 2026-12-21); not yet run with a real leader in the user's default core

Plan p365, phase 5. Phases 3 and 4 put workers on herdr-core (`hc`, docs/notes/2026-12-14-hc-backend-s5.md, docs/notes/2026-12-14-opt-in-live-db.md). This phase lets the leader run in an hc terminal (a Herdr.app tab) too: `flowryn lead` records it, and the rewake and the fresh-conversation `/clear` type to it there. All plain code: a pane id form, a socket check, an allow list in the hc client and the existing pane checks. No model call.

The Herdr backend, `[workers] terminal`, the notifier's Herdr channel and the Herdr docs all stay. Removing them is phase 6, after a clean F2 report (the leader's call of 2026-12-14).

## What the leader records

- `flowryn lead` reads `HC_TERMINAL_ID` and `HC_TERMINAL_SOCKET` (set in every hc terminal) before `HERDR_PANE_ID`. In an hc terminal it sends `lead.open` the pane `hc:<address>` (`hc:t7`) and the flag `pane-socket`. `leader_sessions.pane_id` keeps that string: no migration, as `runs.herdr_session` keeps `hc:<socket>`.
- The daemon keeps an `hc:` pane only when the address is a plain local one (`[A-Za-z0-9._-]{1,64}`) and `pane-socket` is the core of the daemon's open hc host (`[hc] socket` or the default, as it was when the daemon started: a changed `[hc] socket` takes a restart), compared by real path. Otherwise it stores no pane, appends `leader.pane_refused {session, pane, reason}` and returns `pane_refused`; `flowryn lead` prints that it cannot wake this leader by typing and carries on. A leader in a lab core or another machine's core is never typed to.
- `leader claim` takes no pane, so it needed no change.

## How the daemon reaches it

- The hc client still refuses any call that names a terminal Flowryn did not start, with one exception: the addresses of open leader sessions with an `hc:` pane (`hcLeaderAddresses`, read on every call) may be named by `terminal.get`, `terminal.read` and `terminal.send` only. Never `run`, `label`, `interrupt`, `kill` or `rm`, and never a list or subscription without the worker label. The refusal happens before a byte is sent.
- The rewake and fresh paths take the session's host from its pane id (`leaderTerminal`), so one daemon serves a leader on either host. The notifier keeps Herdr's runtime: hc has no notifications, so a leader on hc gets the macOS notifier and `[notify] command` only.
- The pane checks are the same as on Herdr (`typeWhenSafe`, src/leader/rewake.ts), with two hc differences:
  - hc names only the foreground process (no shell). The leader's harness passes when it is in that process's group (under `flowryn lead`, its child shares the group), from the process table's pgid. A process only under it (a job suspended under a shell now in front) does not. A ps that cannot answer refuses.
  - hc's screen has no escape codes, so Claude's dim placeholder cannot be told from a draft: any composer text refuses, with "the leader's composer is not empty (herdr-core cannot tell a placeholder from a draft); type to the leader".
- An idle leader is typed to with hc's own guard (`if: "idle"`), so a turn that starts in the last instant wins; a refusal (`status_mismatch`, `blocked`) is a refused wake with its reason, not an error. hc's `if` takes only `idle` or `working`, and a Claude leader reads `done` after a turn, so a done leader is typed to after the same status and screen re-read as on Herdr.
- `doctor`'s `herdr` line says "only a leader in a Herdr pane needs it" once no project runs on Herdr.
- `PROTO` is 12 (the `pane-socket` flag and `pane_refused` reply).

## Live results

`spikes/hc/x08-leader-keys.sh` (scratch core, `spikes/hc/run.sh` runs it) drives the real `typeWhenSafe` through the real `HcClient` (`spikes/hc/leader-keys.ts`) against Claude Code 2.1.347 on haiku, running as the child of a shell in front as under `flowryn lead`. hc 0.1.23, 2026-12-14: **confirmed**.

| | Assumption | Result |
|---|---|---|
| A1 | After a turn the empty composer reads empty in plain text, so the wake line is typed and runs | typed; its reply on screen |
| A2 | `if` refuses a paste in another state, and takes only `idle` or `working` | `if: working` on a done terminal: `status_mismatch`, nothing typed; `if: done`: `invalid_params` ("expected `idle` or `working`") |
| A3 | A pasted `/clear` runs | typed; the earlier replies left the screen |
| A4 | `terminal.get` names the process in front, with the harness its child | `bash` in front, `claude` its child; the pane check passed |

The refusals for a draft and for kill or rm of a leader terminal are proven in unit tests, not live.

## Tests

- `test/unit/hc.test.ts`: the leader allowance (get, read, send only, only for a leader address, read on each call, refused before sending) and `typeLine`'s `if: "idle"` against the fake's guard.
- `test/unit/leader-wakes.test.ts` "rewake: a leader in a herdr-core terminal": the wake line to the address with the guard, refusals (composer text, working, gone, status mismatch, not under the foreground process, ps failing) and `runsLeader`.
- `test/unit/lease.test.ts`: `acceptPane`, `hcLeaderAddresses` and `leaderPane`.
- `test/integration/leader-hc.test.ts`: through the daemon and the fake core, the rewake pasted with `if: idle` and nothing but get, read and send; a composer with text refused with its reason; a terminal in another core refused at `lead.open`.
- `test/unit/runtime.test.ts`: doctor's `herdr` wording.

## Phase 6 (follow-up)

After a clean F2 report: delete src/runtime/herdr, the Herdr dialect of the fake, `openHerdrRuntime`, the notifier's `herdr` channel and `[notify] herdr`, `[workers] terminal`, the `HERDR_PANE_ID` read, `spikes/lib/herdr-lab.sh`, the M0 Herdr contract rows and Herdr-only docs; README setup then names hc only.
