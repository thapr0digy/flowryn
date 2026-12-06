# A verification whose outcome cannot be recorded

- Status: done
- Open: not yet seen live on a full disk

On 2026-12-06 the disk filled and v2128 logged "could not record the outcome: database or disk is full". Its row stayed `running` with every step `waiting`, it kept its validation slot, `flowryn verify` attached to it, its auto-merge waited on it, and `flowryn daemon restart` refused because of it. Now such a verification ends as an error and runs again.

## What happens now (src/verify/runner.ts)

- **Retry.** When the outcome write fails, the job first cleans its checkout. Then it retries the same write after 1 s, 4 s and 16 s (`OUTCOME_RETRY_MS`). A daemon that is stopping skips the retries (it checks before each one), because startup recovery records the row.
- **Held in memory.** When every retry fails, the job releases its slot and stops running. In memory it becomes an error: `its outcome could not be recorded (<the write's error>); it ended <passed|failed|error>`, with its steps as they ended.
- **Stale.** `staleVerification` calls a `running` row stale when no runner in this daemon owns it and either:
  - its outcome is held in memory, or
  - this daemon's startup recovery has finished (`recoverVerifications`) and it showed no work (its start, or the start of a step's latest attempt) for longer than its deadline. The deadline is the default 30 min run deadline or its longest step deadline, whichever is longer.

  Before recovery finishes, a quiet row is not stale: it may still belong to the last daemon, and only recovery ends the step processes it left and keeps the slot held while they run. A queue pass or `flowryn verify` arriving through the spool before recovery therefore leaves it alone. An outcome held in memory is always this daemon's own job, so it is stale even before recovery finishes, or if recovery threw. Daemon shutdown (`stopVerifications`) clears the flag.
- **Recorded later.** Each pass of the verify queue (`drainVerifyQueue`) first calls `reapVerifications` (named `endUnownedVerifications` before docs/notes/2026-12-06-a-verify-whose-uh.md). That writes every stale row as an error with its `pr.verified` event, releases its slot and requeues it once at the front (`requeueInterrupted`); a row whose task ended is not requeued (that note). An auto-merge waiting on it follows the requeued request. A row that still cannot be written stays stale until the next pass.
- **Restart.** `restartGuards` does not count a stale row. `carriedValidations` lists it as `flowryn verify v<N> of <pr> is stale: <why>`, so the restart's reply and event show it. Startup recovery reruns it.
- **`flowryn verify <task>`.** `attachableVerification` does not attach to a stale row. It ends that row as an error (not requeued: this call starts a new one), and the call queues or starts a fresh verification.

Only `flowryn verify` checks for a stale row before attaching. The other places that follow a running row (the queue's `followRunning`, auto-merge's `verifyOfHead`, `checkAtHead`) run after the queue pass has already ended stale rows.

## Tests

`test/unit/verify.test.ts`:

- A failed outcome write, in a daemon whose startup recovery has not run: a trigger fails every write that ends the row. Checked: the retries, the slot released, the row stale, no restart guard, the row listed with what a restart carries, a pass that still cannot write, then recorded as an error and requeued once the trigger is dropped.
- A write that fails once: recorded on the first retry.
- Before startup recovery, a 65 min quiet row the last daemon left is not stale: a queue pass ends nothing, `flowryn verify` attaches, and the slot stays held. Recovery then ends its step and records it.
- A stale running row, 65 min quiet: no restart guard, not attached to, ended as an error with its slot released. A fresh row beside it still blocks a restart and is attached to.
