# Free the worker slot while a run waits outside its worker

- Status: done
- Open: not yet run live on appsec-signal; the wider rule (any landing mode, landing, holds) not yet run live

Plan p104, proposal 7, widened by task an-idle-run-9p. On 2026-11-22 at 08:4x, 2 of 7 held worker slots belonged to ship runs that had delivered and were only waiting to land, while fixes waited for a slot. On 2026-12-01 at 22:30, 6 of 8 were idle: PR-mode ships waiting days on a human merge, leader-held runs, and a landed scout whose cleanup was refused, with six tasks waiting behind them. A worker that only waits on a human or another system has nothing to do until that moves. Lauren Tan's rule (pstack) is that each fix round goes to a fresh agent with the original brief plus the failure. Plain code: lease releases, a scheduler step and the launch choices of a send-back and a release. No model, no config key, no migration.

## What happens

1. **At delivery.** Every ship `deliver` (`--pr` or `--local`, on any landing mode: batch, queue, auto-merge, a human merge) releases the run's worker slot in the delivery's own transaction, with the reason `delivered to the landing line` (`pool.released`). The stage pools went back at delivery already. The scheduler is kicked, so waiting work can take the slot.
2. **At landing.** A landed run (a proven merge, or a scout's report) releases every lease it still holds, the worker slot too, with the reason `run.landed`. A refused cleanup changes nothing: the run holds no slot while its worktree waits for `flowryn cleanup`.
3. **While held.** Each scheduler pass frees the slots of a held run (`flowryn hold`) whose worker the reconciler reads `idle`, that has acknowledged every steer (the hold steer first), and has no operation open and no launch pending but a relaunch or fresh stage, which it keeps (`freeHeldWorkers`, `src/sched/pools.ts`). Its worker slot and stage pools go back with the reason `held by the leader`, as a dead worker's do, and an active stage waits again.
4. **The idle worker is retired.** Each scheduler pass exits the worker of every live run whose latest worker slot was freed for one of those three reasons and that the reconciler reads `idle`. It is not retired while a launch is pending, an operation is open or escalated, or a steer is unacknowledged (`workersToRetire`); a run waiting for its grant with a launch pending is parked instead (docs/notes/2026-12-28-a-run-waiting-3s.md). The exit uses the worker's recorded identity, as a fresh stage's replacement does, and records `run.worker_retired` (`pid`, `reason`, `detail`). The reconciler then reads the worker dead, as `exited_after_delivery` for a delivered or landed run and as retired for a held one. Neither is a failure, so nothing auto-resumes it and no item opens. A refused exit is logged and retried on the same backoff as a refused replacement. The worktree and its uncommitted files are untouched; the cleanup guard is unchanged.
5. **A send-back starts a fresh session.** (Changed by fewer-send-backs-uv: a send-back now relaunches the worker's stored session where it can, and starts a fresh one only when that session cannot be resumed; docs/notes/2026-12-02-fewer-send-backs-uv.md. What follows describes the fresh session.) Any send-back of a delivered run asks for a `stage` launch, not a `resume`. That covers a light-check failure, a conflict, a batch drop, PR review feedback (`src/reconcile/reviews.ts` sends a delivered run back), a failed verify, `flowryn decline`, or a validator-passed gate reopened. The run waits for the scheduler's grant, which takes a worker slot again (and the stage's pools), exits the old worker if it is still alive, gives the run a new session id (`run.fresh_worker`) and launches it in the same worktree on the same branch. Its task file carries:
   - the stage's steps,
   - the send-back text as the stage note (the failing step and its log tail),
   - the carried context (the plan brief),
   - the task as dispatched.

   One rule decides the launch for every send-back: `workerReturnLaunch` (`src/lifecycle/send-back.ts`). It returns `relaunch` (or `stage` when the stored session cannot be resumed) when the run's latest worker slot was freed at delivery or while its next stage waited for a worker slot (docs/notes/2026-12-11-research-scouts-take-we.md), `resume` for a worker gone otherwise, and none while the worker holds its slot.
6. **A release relaunches the held session.** `flowryn release` on a run whose slots were freed while held asks for a `relaunch` (a pending fresh `stage` stays one) and waits for the scheduler's grant (never a direct launch). The grant takes the worker slot and the stage's pools again, exits the old worker if it still lives, and resumes its own session, which then gets the release steer.

`flowryn capacity` counts live leases only (`liveCounts`), so a waiting run no longer shows as a used worker slot.

## Choices

- **A fresh session in the same run, not a new run.** The landing line, approvals, merge records and the backlog all key on the run and its branch. A new run would need a second delivery path. The fresh session gets what a new run would: the brief, the failure and the branch. This is the same mechanism a workflow stage with `fresh = true` uses.
- **Every landing mode, not only batch.** The first version freed only batch projects' slots, so a queue project's send-back could resume a session that knew the branch. In practice PR-mode ships waited days on a human merge, each holding a slot. The fresh session's brief and failure tail are enough to fix a send-back.
- **A held run resumes its own session.** A hold pauses work mid-stage, so the release relaunches the stored session rather than starting a fresh one: the worker keeps what it was doing.
- **Retired once idle, not at the delivery or hold call.** The worker is still mid-turn when `deliver` or `hold` replies. The reconciler's `idle` reading means the turn ended. Retiring a worker that owes an acknowledgement would lose that steer, so it is kept until it acknowledges.
- **The scheduler frees and retires, not the reconciler.** The scheduler already exits workers by identity (fresh stages, relaunches), with a backoff on refusal, and its passes are serialized with its grants, so a retirement never races a launch that the scheduler itself starts.
- **No config option.** A waiting worker only holds a slot.
- **No new state.** Whether and why a slot was freed is read from the run's latest `pool_leases` row (`released_by`), so it survives a restart and needs no migration.

## Known limits

- A leader's `flowryn steer` to a delivered run whose worker was retired is refused (`run_not_active`) with the hint `flowryn decline <task> --body-file -`, which sends the run back to a fresh worker with those words. Other steers to a retired delivered worker (a stacked base's new head) reach no one until a send-back starts a fresh worker.
- The fresh session loses the old one's in-context knowledge. The brief, the failure tail and the branch's commits are what it has, which is the proposal's intent.
- A landed run whose cleanup was refused has no worker left to fix it: `flowryn cleanup` and the guard's refusal tell you what is left.

## Tests

- `test/unit/freed-worker-slot.test.ts`, through the real scheduler, send-back, landing and hold verbs:
  - only the latest slot counts;
  - an idle freed worker is retired once, with its event, and a dead one never;
  - workers are kept when they hold their slot, exited for another reason, are busy, owe an acknowledgement, or were sent back;
  - a refused exit backs off;
  - a landed run whose cleanup was refused holds no slot, and its idle worker is retired;
  - a held run frees its slots once its worker is idle and has acknowledged the hold, `flowryn capacity` then counts no worker slot, and `flowryn release` gets one again only through the grant, which relaunches the stored session;
  - a send-back after the slot was freed asks for a fresh session, and the grant takes the worker slot, exits the old worker and launches `stage` with a new session and the failure in the note;
  - a leader's steer to a retired delivered worker is refused with the decline hint;
  - a worker that holds its slot carries on with a steer, and one gone otherwise resumes.
- `test/unit/observed.test.ts`: a held run's retired worker is read dead with no resume and no failure item.
- `test/integration/workflows.test.ts`: a no-mistakes PR delivery frees the worker slot.
- Every send-back path's integration test (the conflict nudge, `decline`, the away validator's changes, a failed auto-merge or auto-verify, PR review feedback, a stacked base's landing, a policy follow-up) scripts the build session apart from the fresh ship-stage session (`FAKE: in <stage>`) and reads the send-back in the fresh session's task file. `test/integration/capacity.test.ts`: two deliveries start the two oldest runs waiting for a worker.
- `test/integration/landing-batch.test.ts`, with a real daemon and fake workers: a delivery frees the slot, the idle worker is retired and read dead, the light check's send-back starts a fresh session (no auto-resume), which commits the fix carried in the failure and delivers again, and the branch lands.
