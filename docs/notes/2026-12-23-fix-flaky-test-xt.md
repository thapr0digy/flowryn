# Three load flakes: the usage probe's order, the Pi gate confirm's wait, and the capacity drain

- Status: done

In verify v3347 (task finished-work-lands-8u), three integration tests failed under `FLOWRYN_TEST_JOBS=8`, then passed 3 of 3 alone (v3349). Each had its own cause. None of the fixes adds a retry, a skip or a longer test timeout.

## The usage pause's probe went to a newer run

`workflows.test.ts` "with no live Claude session left, the pause expires and lets one probe through" failed with the probe on the second waiting run, not the first (`expect(probes()).toEqual([b.run])`).

A grant pass reads each candidate's usage gate at its own `now()`. The candidates are in grant order, oldest first, but the pass awaits sign-in, quota, harness and host checks between them. When the pause expired during those awaits, the older run had already been held ("paused") and a newer run in the same pass read "probe" and took it. On a loaded host the awaits are long, so the expiry often fell inside a pass.

The fix: a grant pass reads its usage gates at one clock, taken when the pass starts (`GrantPass.at` in `src/sched/scheduler.ts`). Every run in a pass sees the same verdict, so the oldest waiting run probes on the next pass. The re-read inside the grant's transaction still uses the real clock, so a pause re-armed meanwhile still holds.

## The Pi gate confirm read a slow daemon as unreachable

`m5-exit.test.ts` "Pi leader: the shell cannot pass a gate; the flowryn_gate_pass confirm does" failed with `Flowryn is not reachable; nothing was passed.`

The Pi leader's `flowryn_gate_pass` tool asks `hook gate-summary` first. Hooks wait 2 s for the daemon and then step aside, so a hook never stalls a busy-signal report. Only `merge-summary` had the longer wait (60 s). A daemon slowed past 2 s by the load made the gate confirm, and the key fetch after it (`hook approval-key`), read as unreachable.

The fix: `merge-summary`, `gate-summary` and `approval-key` (the Pi confirm tools' hooks) wait 60 s, like a CLI verb (`CONFIRM_TOOL_TIMEOUTS` in `src/cli/commands/hook.ts`). You asked for the call and are waiting on it. The other hooks keep the 2 s wait.

## Tests

- `test/unit/account-capacity.test.ts` "a pause that expires while a pass awaits another account's checks gives its probe to the oldest waiting run": the pause expires while another account's quota read runs. On the old scheduler the newer run takes the probe (`r2:fresh` launched).
- `test/integration/m5-exit.test.ts` "the flowryn_gate_pass confirm waits out a daemon slower than a hook's 2 s": the daemon is stopped (SIGSTOP) for 3 s during the confirm. On the old timeouts the tool answers `Flowryn is not reachable`.
