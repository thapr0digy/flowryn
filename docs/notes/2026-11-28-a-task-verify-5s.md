# A task verify's lone failing test is rerun alone before it is reported red

- Status: done
- Config: none new (the step key `rerun_failed`, docs/notes/2026-11-22-phase-flake-earns-a3.md)

A law from the weekly corrections scout (corrections-become-check-i9, corrections m1280 and m1347): verifies v968, v973 and v1111 each went red on one test the leader then had to run alone by hand to show it was load. Flakes earn one rerun (docs/notes/2026-11-22-phase-flake-earns-a3.md) gave that rerun to landing batches only. A task's own `flowryn verify` now earns the same one, with the same parser (`failedTests`), `FLAKE_PASSES`, weekly rule, `flaky_tests` rows, fix task and events. The AGENTS.md prose "rerun it alone before you debug it" is replaced by this check.

## What happens

1. A leader-started verify of a task (`flowryn verify`, request source `cli`) fails at a step that exited non-zero and has `rerun_failed`, or at the laws step (docs/notes/2026-11-22-phase-flake-earns-a3.md "The laws step"). Its manual router (`routeManualVerifies`, `src/verify/route.ts`) asks `startTaskFlakeRerun` (`src/verify/flake.ts`) before it sends the work back or escalates. The run is checked first as before: a redelivery past the verified head still skips it.
2. `flakeCandidate` reads the failing tests and applies the weekly rule, as for a batch. A refusal records `verify.flake_refused` (`of_task`, `ref`, `head`, `of`, `why`) and the red is routed as before.
3. Otherwise one verify request for the same head under the same policy is queued, made as the red one's was (`requeue`, `src/verify/queue.ts`: same PR, branch, PATH, and a leader's stays a leader's), and `verify.flake_rerun` records the rerun: `of_task`, `ref`, `head`, `of`, the step and its place, the command, targets, tests and the request. That event is the rerun's pending state; a task has no batch row to hold it. When the runner admits that request, `pendingFlakeFor` finds the event by its request and the failed step runs only its failing files or packages, 3 times.
4. The finished rerun is routed by the same router. `judgeTaskFlake` judges it first:
   - **Green**: the verify passes. `recordFlake` writes the `flaky_tests` rows, files one fix task (`filed_by` "daemon (flaky tests in the verify of task `<task>`)") and appends `verify.flake` with `of_task` in place of `batch`. Nothing is sent back. The briefing shows it once: `Flake 09:12: the verify of <task> (<project>): … passed 3 of 3 alone; …`.
   - **Red**: `verify.flake_rerun_failed` (`ran` false when an earlier step stopped the rerun step), and the red rerun is routed as any red: sent back with the rerun's log, or escalated.
5. There is never a second rerun at a head (`taskRerunAt`, by the `verify.flake_rerun` event of that ref and head).

The router now also reads passed verifications whose steps carry `rerun`, so a green rerun is judged. Every other passed verify is still never routed.

## Long logs

`failuresOf` scans the failed step's whole log, streaming (a-task-verify-qq): 64 KiB at a time, each chunk's lines sanitised together, a line carried across chunks cut to its first 4,096 characters (the name patterns read a line's head; an `Unhandled error` or `[build failed]` past that on such a line is missed, which bun and Go never print). Each line is redacted on its own before it is parsed: redacting a whole chunk let a lone PEM marker in a failing assertion's output blank the lines around it, a `(fail)` line included, and that test dropped out of the rerun. A secret is removed before any name is captured or cut to length, so no part of it reaches `flake.tests`. Memory is one chunk and one line, whatever the log's size; the parser stops at the first line that rules a rerun out or once past `MAX_TARGETS`/`MAX_TESTS`. `FAILURE_LOG_BYTES` (16 MiB) caps the scan's time: a longer log earns no rerun. Flowryn's own logs (unit ~550 KB, integration up to ~1.4 MB, a `(pass)` line per test) are read whole, so an early failure is never missed and the summary bun repeats is still not attributed to the last file. Before, only logs up to 256 KiB were read and Flowryn's own verify was refused (`verify.flake_refused`).

## Why this shape

- **The router, not the runner.** Routing a red leader verify already lives in one place; the rerun is one more rule there, before the send-back. The runner only learns which request is a rerun, as for a batch.
- **An event, not a column.** A task verify has no row of its own to hold a pending rerun. The `verify.flake_rerun` event already carries every field, and the rerun is found by its request id, so no migration.
- **The auto-merge path too, since 2026-12-09.** It was left out at first, because its red goes back to the worker whose diff is the only suspect. Then a flaky test on main blocked every auto-merge (v2297, v2298), so the auto-merge's verify now earns the same rerun through the same rule (docs/notes/2026-12-09-the-config-reload-df.md).

## Tests

`test/unit/verify-route.test.ts`, "a task verify's flake rerun": the law case (a red leader verify on one bun test file queues a rerun instead of a send-back, and admission narrows the step); green (verify.flake, flaky_tests row, one fix task, no send-back, judged once); red (verify.flake_rerun_failed, sent back from the rerun, no second rerun); and no rerun for a log naming no test or a step without `rerun_failed`. The law case fails at c4bf23c (the red is sent back: the run is `running`) and passes at HEAD.

`test/unit/flake.test.ts`: a log past 256 KiB is scanned whole (an early Go failure and a 300 KiB line), a log past `FAILURE_LOG_BYTES` earns none, and a v1685-shaped bun log (~550 KB of `(pass)` lines, one failure inline and again in the summary) yields exactly that one test. Both rows fail at 1d2d1f6 and pass at HEAD. A lone PEM marker in a failing assertion's output (an END before a `(fail)` line, a BEGIN after a file header) hides none of the failures around it, and a secret in a test name is redacted (two names that differ only by a secret count once).
