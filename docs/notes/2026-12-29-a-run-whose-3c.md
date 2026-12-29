# A launch whose prep git is cut off by its deadline waits and retries

- Status: done

On a loaded host a launch's `git worktree add` can take longer than the launcher's 10 s deadline (`TOOL_TIMEOUT_MS`, src/daemon/daemon.ts), and the run used to fail at once ("launch failed: git worktree add failed: git worktree did not finish within 10000 ms"). This is the failure behind the flaky `test/integration/divergence.test.ts` "keep-run on a task deleted by hand".

## Behaviour

- Every git call the launcher makes before it claims the launch goes through one wrapper (`Launcher.git`). A result with runBounded's cut-off code (124 `TIMED_OUT` or 125 `INCOMPLETE`) throws `GitDeadlineError` (src/lifecycle/launch-retry.ts), so no prep step reads a cut-off as git's answer (a cut `rev-parse --verify` used to read as "branch missing"). Any other exit code is returned as before, and a real git failure (128) still fails the run with its old message.
- A cut-off `git worktree add` may leave a half checked-out directory the retry would accept. It is removed (`git worktree remove --force`, then the planned path, then `git worktree prune`, under the repo lock) before the launch waits. If it cannot be removed, the run fails and the reason names the path.
- The deferral goes back through the scheduler: `pending_launch` is set to the launch's mode, `waiting_since` to now, every lease is released (reason "launch git cut off at its deadline") and an active stage goes back to `waiting`. The requested operation stays open, and the next grant reuses it. No Herdr item opens.
- Event `run.launch_deferred`, with payload `{ mode, reason, cause: "git_deadline", step, deadline_ms, attempt, of }`. `step` is the git subcommand, plus `worktree`'s verb (`worktree add`). The Herdr-down deferral keeps its old payload, which has no `cause`.
- Retry wait: the scheduler refuses the grant until `[sched] pass_ms × 2^(n − 1)` after the latest of the run's n consecutive cut-off deferrals. With the default 30 s pass, the waits are 30, 60 and 120 s. The refusal is the run's "why waiting" explanation, `capacity.launch_retry`, and it names the step, the deadline and the retry time.
- Bound: `GIT_DEADLINE_RETRIES = 3`. The fourth consecutive cut-off fails the run with the reason it had before this change. The observed stalls are 10 to 11 s spikes, which one or two spaced retries clear. Four cut-offs in about four minutes means the host is broken in a way a person must see. The count is read from the events: it covers the cut-off deferrals since the run's last `run.launching`, so any launch that gets past every prep git call starts it over. There is no column and no migration.

## Tests

- `test/unit/launcher-herdr-health.test.ts` "a launch whose prep git is cut off at its deadline": a cut-off add defers (launch pending, leases released, partial worktree gone, one event, no Herdr trail); the next grant launches it and the count resets; exit 128 fails as before; the fourth cut-off fails with the old reason; a cut-off branch lookup defers before any add.
- `test/unit/explanations.test.ts` "capacity: a launch whose git was cut off at its deadline": the doubling wait and its explanation, then the grant. Deferrals from before the last `run.launching` hold nothing.
- `test/integration/divergence.test.ts`: a real daemon whose `[tools] git` wrapper stalls the first `worktree add` 11 s defers once, then the worker runs.
