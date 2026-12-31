# A run waiting for its grant gives up its terminal and resumes the same session

- Status: done
- Open: not yet run live; runs that keep their slot while waiting on a stage pool or the host check, and review-gate waits, still keep their worker
- Config: `[sched] park_after_ms`

Task a-run-waiting-3s. On 2026-12-28, 20 runs were live on hc, all idle. Eleven had had their research slot taken back with the reason `waiting for a worker slot` (design done, build waiting), and three were delivered ships sent back with a relaunch pending. None of them was ever retired: the retire step for freed workers (docs/notes/2026-11-22-phase-free-the-rn.md) only takes a run with no launch pending. So each kept a terminal and a harness process open while it waited, possibly for hours. Plain code: one more step in the scheduler's retire pass, and one more liveness value. No model, no migration, no wire change, no contract revision.

## What happens

1. **The rule** (`workersToPark`, `src/sched/pools.ts`). A run is parked when all of these hold:
   - it is not terminal (a held run counts: its grant comes after the release);
   - it waits for a grant with a relaunch or a fresh stage pending (`pending_launch` `relaunch` or `stage`);
   - no operation is open or escalated;
   - its worker is idle and not busy, with every steer acknowledged and no open question; or its worker is already gone, retired or exited before the run was sent back or released, and only its terminal is left;
   - it gave up its last slot because it was waiting with no slot (`waiting for a worker slot`, delivered, landing or held);
   - and the latest of that release, its wait start and its idle start is at least `park_after_ms` ago.
2. **Parking** (`Scheduler.parkWaitingWorkers`, `src/sched/scheduler.ts`). The scheduler skips a run that is backing off, launching, relaunching, or whose live worker has a background Bash job still running. Otherwise it exits the worker through the same verified exit a grant's relaunch uses. Then one transaction:
   - checks again that the run's liveness has not changed and its launch is pending;
   - sets liveness `parked` (`run.liveness`, reason `parked for a grant`);
   - appends `run.worker_retired` with `parked: true` and the slot reason, unless the worker was already gone.

   After that it closes the run's workspace through the TerminalRuntime seam (`closeWorkspace`, the same call landing uses), on Herdr and on hc alike.
   - A refused exit backs off and leaves the run as it was.
   - A failed close is logged and recorded as `run.workspace_close_failed` (`at: parked`). The run stays parked.

   The pending launch, the agent session id and the backlog are untouched, so no tasks-axi intent is recorded.
3. **The grant.** No new path. When the slot frees, the scheduler grants the run its pending launch as before:
   - `relaunch` resumes the stored `agent_session` in a new terminal, in the same worktree, with the run's own env and token (`relaunchWorker` → `replaceWorker` → launcher);
   - `stage` starts a fresh session.

   Parking leaves the recorded process identity (`proc_pid`, `proc_start`, `proc_exe`) and pane id on the run. The grant's exit step checks that identity again, finds the process gone, appends another `run.exited` and launches. If `ps` cannot be read at that moment, the replacement is refused and backs off, as for any other relaunch.
4. **Steers while parked** wait in `messages`. With no hook to carry them their rings stay 0, so `flagUnackedSteers` does not flag them and the reconciler does not mark them lost. The resumed session gets them at its first hook, oldest first.
5. **The reconciler** returns `launching` for any run with a launch pending before it judges liveness, so a parked run (its recorded process and pane are gone) is never resumed, never read as dead, and raises no item or divergence.
6. **What you see.** `flowryn show` and `flowryn fleet` print liveness `parked` beside `waiting`.

The freed-worker retire step (delivered, landing, held, with no launch pending) is unchanged: those runs wait for no grant, so it closes no workspace. Once such a run is sent back or released and waits for its grant, the park rule closes its terminal after the grace.

A parked run has no worker, so it counts as a dead one does where that matters: it does not hold its account's usage probe (`src/sched/usage.ts`), and a checkout move does not list it as live (`src/lifecycle/relink.ts`).

## Config

`[sched] park_after_ms` (default `60000`, a positive whole number of milliseconds): how long a waiting run's worker sits idle before it is parked. The scheduler re-checks on each pass (`[sched] pass_ms`), so a worker is parked within one pass after the grace.

## Choices

- **Extend the retire step, not a new run state.** `parked` is a liveness value set by the scheduler; `stage_state = waiting` and `pending_launch` already say what the run waits for and how it starts again. `runs.liveness` has no CHECK constraint, so there is no migration.
- **Held runs.** With no launch pending, a held run's worker is retired by the held rule (`freeHeldWorkers`, then the retire step). With a relaunch or fresh stage pending (a send-back held at the cost cap), `freeHeldWorkers` frees its slot and this rule parks it. A held run that is parked keeps its pending launch through hold and release, and its steers wait.
- **Review gates are out of scope.** A run at a review gate holds no pending launch and its verdict comes as a steer to the live session. Parking it would need a resume-on-verdict path.

## Known limits

- A run that keeps its slot while it waits on a stage pool or the host check is not parked; it has no slot release to read.
- The grace counts from the latest of three timestamps, so a run that goes busy and idle again restarts its grace.

## Tests

- `test/unit/freed-worker-slot.test.ts` "a run waiting for its grant on no slot is parked":
  - the grace boundary and payload, with no intents and no re-park;
  - the grace counting from the latest timestamp;
  - kept when busy, owing a steer, asking a question or running a background job; a held one is parked;
  - the grant resuming the same session, and a fresh stage getting a new one;
  - a steer while parked delivered first after the resume;
  - a delivered run that was sent back being parked, its worker still alive or already retired;
  - a held run whose worker was retired being parked after its release, the release steer waiting;
  - a refused exit backing off, and a failed close being recorded;
  - hold and release of a parked run.
- `test/unit/reconciler.test.ts`: a parked run whose process and pane are gone raises nothing and is not resumed.
- `test/unit/workflows.test.ts`: the `park_after_ms` default, and bad values refused; a parked probe frees its account's probe slot.
- `test/integration/hc-worker.test.ts`: on the fake hc host, a waiting run's terminal is removed after the grace, `show` reads parked, and the grant resumes the same session (`--resume <id>`) in a new terminal. A parked run can be cancelled.
