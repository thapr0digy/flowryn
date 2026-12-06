# A verification whose outcome cannot be recorded, or whose task ended

- Status: done
- Open: not yet seen live on a full disk. v2128 itself is freed only when the daemon restarts onto a build with this code. The older daemon still running counts v2128 as a restart guard, so that restart has to come from outside it.

On 2026-12-06 the disk filled and v2128 (appsec-signal, PR slidehq/signal#113) logged "could not record the outcome: database or disk is full". It had been admitted at 08:04 Z, and its setup failed before any step started. Its row stayed `running` with every step `waiting`, it kept its validation slot for hours, `flowryn verify` attached to it, its auto-merge waited on it, and `flowryn daemon restart` refused because of it. Its task was cleaned meanwhile. Now such a verification ends as an error and runs again, unless its task ended. A verification whose task ended while it ran is never worth finishing, so it is ended and never requeued.

## What happens now (src/verify/runner.ts)

- **Retry.** When the outcome write fails, the job first cleans its checkout. Then it retries the same write after 1 s, 4 s and 16 s (`OUTCOME_RETRY_MS`). A daemon that is stopping skips the retries (it checks before each one), because startup recovery records the row.
- **Held in memory.** When every retry fails, the job releases its slot and stops running. In memory it becomes an error: `its outcome could not be recorded (<the write's error>); it ended <passed|failed|error>`, with its steps as they ended.
- **Task ended.** `taskEndedUnder` gives a reason when the verification has a task, that task's newest run is in `TASK_ENDED` (`landed`, `cleaned`, `failed` or `cancelled`), and that run ended at or after the verification started. A landed or cleaned run ended at its first `run.landed` event, because later writes (its worker retired, its cleanup refused or done) move its `updated_at` and `ended_at`; a run with no such event uses `ended_at`, else `updated_at`. The reason reads `its task <id> ended while it ran (run <run> is <state>)`. A verification keeps running when it has no task (a landing batch, a baseline, `flowryn verify <pr>`), when its task has no run, when the task's newest run is still at work, or when that run ended before the verification began (a deliberate re-verify of finished work).
- **Stale.** `staleVerification` (given the database) calls a `running` row stale when no runner in this daemon owns it and one of these holds:
  - its outcome is held in memory, or
  - this daemon's startup recovery has finished (`recoverVerifications`) and its task ended while it ran (detail `no runner owns it and <the reason>`), however recently it worked, or
  - startup recovery has finished and it showed no work (its start, or the start of a step's latest attempt) for longer than its deadline. The deadline is the default 30 min run deadline or its longest step deadline, whichever is longer.

  Before recovery finishes, a quiet row is not stale: it may still belong to the last daemon, and only recovery ends the step processes it left and keeps the slot held while they run. A queue pass or `flowryn verify` arriving through the spool before recovery therefore leaves it alone. An outcome held in memory is always this daemon's own job, so it is stale even before recovery finishes, or if recovery threw. Daemon shutdown (`stopVerifications`) clears the flag.
- **Recorded later.** Each pass of the verify queue (`drainVerifyQueue`) first calls `reapVerifications` (formerly `endUnownedVerifications`). That writes every stale row as an error with its `pr.verified` event, releases its slot and requeues it once at the front (`requeueInterrupted`). An auto-merge waiting on it follows the requeued request. A row that still cannot be written stays stale until the next pass.
- **Halted.** The same pass halts any job of this daemon whose task ended. Its step process groups are killed and its model calls aborted (`haltJob`, shared with daemon shutdown). The job records the reason as its error, cleans its checkout and releases its slot, as any job end does. A daemon stop that lands during the halt takes precedence and records the row as stopped mid-run.
- **Never requeued.** `requeueInterrupted` decides every rerun. It refuses one whose task ended, as it refuses a rerun of a rerun, with a `verify.not_requeued` event naming the reason. This covers a stale row, startup recovery and a daemon stop, so a recovered v2128 stays ended.
- **Restart.** `restartGuards` does not count a stale row. `carriedValidations` lists it as `flowryn verify v<N> of <pr> is stale: <why>`, so the restart's reply and event show it. Startup recovery reruns it unless its task ended.
- **`flowryn verify <task>`.** `attachableVerification` does not attach to a stale row. It ends that row as an error (not requeued: this call starts a new one), and the call queues or starts a fresh verification.

Only `flowryn verify` checks for a stale row before attaching. The other places that follow a running row (the queue's `followRunning`, auto-merge's `verifyOfHead`, `checkAtHead`) run after the queue pass has already ended stale rows.

No verb cancels a verification: the queue pass decides from the runs table alone. A live runner never sits with steps that never start, because every setup command runs through `runBounded` with its own deadline, and the steps carry their own deadlines.

## Tests

`test/unit/verify.test.ts`:

- A failed outcome write, in a daemon whose startup recovery has not run: a trigger fails every write that ends the row. Checked: the retries, the slot released, the row stale, no restart guard, the row listed with what a restart carries, a pass that still cannot write, then recorded as an error and requeued once the trigger is dropped.
- A write that fails once: recorded on the first retry.
- Before startup recovery, a 65 min quiet row the last daemon left is not stale: a queue pass ends nothing, `flowryn verify` attaches, and the slot stays held. Recovery then ends its step and records it.
- A stale running row, 65 min quiet: no restart guard, not attached to, ended as an error with its slot released. A fresh row beside it still blocks a restart and is attached to.
- The v2128 row: no step started, its task's run cleaned after it started, quiet 5 min. It is no restart guard, and it is listed as carried. It is ended at the next pass with its slot freed, not requeued, with a `verify.not_requeued` event. A row whose task's run landed is ended the same way. Rows of an open task, or of a task that ended before they started, keep their slots and guards, including a re-verify of a task that landed before it started and was cleaned after.
- Startup recovery ends a row the last daemon left whose task ended since, and does not requeue it.
- A running `sleep 30` job: a pass while its task is open leaves it alone. Once its run is cleaned, the next pass halts it within seconds, records the reason as its error, frees its slot and does not requeue it.
