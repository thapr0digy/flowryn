# Three load flakes: the usage probe's order, the Pi gate confirm's wait, a late worker Stop and the Docker scan

- Status: done

In verify v3347 (task finished-work-lands-8u), three integration tests failed under `FLOWRYN_TEST_JOBS=8`, then passed 3 of 3 alone (v3349). Each had its own cause. None of the fixes adds a retry, a skip or a longer test timeout.

## The usage pause's probe went to a newer run

`workflows.test.ts` "with no live Claude session left, the pause expires and lets one probe through" failed with the probe on the second waiting run, not the first (`expect(probes()).toEqual([b.run])`).

A grant pass reads each candidate's usage gate at its own `now()`. The candidates are in grant order, oldest first, but the pass awaits sign-in, quota, harness and host checks between them. When the pause expired during those awaits, the older run had already been held ("paused") and a newer run in the same pass read "probe" and took it. On a loaded host the awaits are long, so the expiry often fell inside a pass.

The fix: a grant pass reads its usage gates at one clock, taken when the pass starts (`GrantPass.at` in `src/sched/scheduler.ts`). Every run in a pass sees the same verdict, so the oldest waiting run probes on the next pass. The re-read inside the grant's transaction still uses the real clock, so a pause re-armed meanwhile still holds.

## The Pi gate confirm read a slow daemon as unreachable

`m5-exit.test.ts` "Pi leader: the shell cannot pass a gate; the flowryn_gate_pass confirm does" failed with `Flowryn is not reachable; nothing was passed.`

The Pi leader's `flowryn_gate_pass` tool asks `hook gate-summary` first. Hooks wait 2 s for the daemon and then step aside, so a hook never stalls a busy-signal report. Only `merge-summary` had the longer wait (60 s). A daemon slowed past 2 s by the load made the gate confirm, and the key fetch after it (`hook approval-key`), read as unreachable.

The fix: `merge-summary`, `gate-summary` and `approval-key` (the Pi confirm tools' hooks) wait 60 s, like a CLI verb (`CONFIRM_TOOL_TIMEOUTS` in `src/api/worker-timeouts.ts`). You asked for the call and are waiting on it. Two Claude leader hooks can wait as long: docs/notes/2026-12-28-fix-flaky-test-zr.md and docs/notes/2026-11-30-accept-the-user-bk.md.

## A worker's Stop answered too late lost its steer for the busy lease

`capacity.test.ts` "24 ships against 20 worker slots" timed out waiting for "2 delivered". Stressed 5 at once, it failed 4 of 10 runs, also at "Docker evidence for the QA runs". Both times one worker never started its next stage.

The scheduler starts a stage with a steer, and a worker that just ended its turn after `stage done` often gets it on its Stop. The daemon answered that Stop with the steer, recorded it as rung, and marked the run busy ("continued", a 10-minute lease). But the hook process had already given up after its 2 s wait, so the harness ended the turn and the worker sat idle. No later hook came to notice the loss, and the idle waiter delivers nothing to a run the daemon thinks is busy. A real Claude worker on a loaded host does the same.

The fix: the hook's 2 s wait (`WORKER_TIMEOUTS`, moved from `src/cli/client.ts` to `src/api/worker-timeouts.ts`) is now shared with the daemon. A worker's Stop handled at or after its hook process's start plus that wait is a plain turn end. No steer, background hold or turn-end reminder continues it, and the run goes idle. The steer stays due, and the idle waiter delivers it. The same check (`replyTooLate` in `src/lifecycle/hooks.ts`) covers the other worker hooks that carry a steer: a late PostToolUse leaves it due, and a late PreToolUse leaves an urgent steer due and starts the tool's clock, since the tool runs. The leader's digest already has the same rule (`digestDeadline`, race 2 in `races.test.ts`).

## Docker evidence waited behind every run's pane read

With that fixed, the same stress still failed 1 run in 10 at "Docker evidence for the QA runs". The reconciler read Docker's labels only at the end of a full pass. A full pass reads each open run's pane, process and status in turn. With 24 runs on a loaded host (load average 60 to 80) that took over 20 s, so the five QA containers went unseen past the test's 15 s.

The fix: every full pass asked for (startup, reconnect, kick or steady tick) starts the Docker scan beside the run pass (`scanDockerBeside` in `src/reconcile/reconciler.ts`). Only one scan runs at a time, and `stop()` waits for it. The scan needs nothing the run pass reads: a run judged dead later gets its leftover P1 on a later tick. The interval is still `[reconcile] pass_ms`, but a large fleet no longer delays it.

## Tests

- `test/unit/account-capacity.test.ts` "a pause that expires while a pass awaits another account's checks gives its probe to the oldest waiting run": the pause expires while another account's quota read runs. On the old scheduler the newer run takes the probe (`r2:fresh` launched).
- `test/integration/m5-exit.test.ts` "the flowryn_gate_pass confirm waits out a daemon slower than a hook's 2 s": the daemon is stopped (SIGSTOP) for 3 s during the confirm. On the old timeouts the tool answers `Flowryn is not reachable`.
- `test/integration/races.test.ts` "2w. a silent hook timeout on a worker's Stop": a Stop whose hook process started 40 s ago carries no steer and leaves the run idle with the steer unrung. A Stop on time then carries it. On the old handler the late Stop carries the steer (`Received: "m1"`).
- `test/integration/races.test.ts` "2x. a silent hook timeout on a worker's post-tool" and "pre-tool": a late reply leaves the steer unrung, and the next hook in time carries it.
- `test/unit/reconciler.test.ts` "a steady tick reads Docker's labels beside a run pass that is still reading panes", and the same for a startup pass, a reconnect and a kick: a pass blocked in a pane read still gets the run's Docker evidence. On the old pass nothing is recorded.
