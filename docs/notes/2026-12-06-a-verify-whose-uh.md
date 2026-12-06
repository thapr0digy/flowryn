# A verification whose task ended

- Status: done
- Open: v2128 itself is freed only once the daemon restarts onto a build with docs/notes/2026-12-06-a-verify-whose-qa.md; that daemon's restart guard counts v2128, so the restart has to come from outside it

v2128 (appsec-signal, PR slidehq/signal#113) was admitted at 08:04 Z on 2026-12-06, while the disk was full. Its setup failed before any step started, and its error outcome could not be written. The daemon then running predates the fix in docs/notes/2026-12-06-a-verify-whose-qa.md, so it left the row `running`, every step `waiting`, holding one of the three validation slots for hours. Its task was cleaned and its merge gate passed meanwhile. That fix is the root-cause fix: startup recovery ends such a row, and so does a queue pass once it is quiet past its deadline. This note adds a second rule: a verification whose task ended while it ran is never worth finishing.

## The rule (src/verify/runner.ts)

- **Task ended.** `taskEndedUnder` gives a reason when the verification has a task, and that task's newest run is `cleaned`, `failed` or `cancelled`, and that run ended at or after the verification started. A verification with no task (a landing batch, a baseline, `flowryn verify <pr>`) keeps running. So does a task with no run, a task whose newest run is open, or a task whose run ended before the verification began (a deliberate re-verify of finished work).
- **Unowned rows.** `staleVerification` (which now takes the database) calls an unowned row stale at once when its task ended. It does not wait for the 30 min quiet deadline. The startup-recovery gate still applies: before recovery has run, nothing is stale. Detail: `no runner owns it and its task <id> ended while it ran (run <run> is <state>)`.
- **Owned jobs.** Each queue pass runs `reapVerifications`, which replaces `endUnownedVerifications`. It halts a job of this daemon whose task ended. The job's step process groups are killed and its model calls aborted (`haltJob`, shared with daemon shutdown). The job records itself as an error whose detail is the reason, cleans its checkout and releases its slot, the same way any job end does. A daemon stop that lands during the halt takes precedence: the row is recorded as stopped mid-run.
- **Never requeued.** `requeueInterrupted` is the one place that decides on a rerun. It now refuses a verification whose task ended, with a `verify.not_requeued` event that names the reason. This covers a stale row, startup recovery and a daemon stop. A recovered v2128 therefore stays ended.

No verb was added: the reaper decides from the runs table alone.

The only verify that runs with no runner is one whose runner died. Steps that never start inside a live runner are not possible: every setup command runs through `runBounded` with its own deadline, and the steps carry their own deadlines.

## Tests

`test/unit/verify.test.ts`:

- The v2128 row: its task's run was cleaned after it started, it has been quiet 5 min, and none of its steps started. It is no restart guard and is listed as carried. The next pass ends it as an error and frees its slot, with no requeue and a `verify.not_requeued` event. Rows of an open task, and of a task that ended before they started, keep their slots and their guards.
- Startup recovery ends a row the last daemon left whose task ended since, and does not requeue it.
- A running `sleep 30` job: a pass while its task is open leaves it alone. Once the run is cleaned, the next pass halts it within seconds, records the reason as its error, frees its slot and does not requeue it.
