# Fewer send-backs: a light check before deliver, and send-backs that resume

- Status: partial
- Open: not yet run live; merge rules for Signal's hotspots (tests/ui/golden.json, ui/src/api/types.gen.ts, tests/ui/check.mjs) belong in Signal's own `.gitattributes`, filed as a finding, not built here
- Config: `[projects.<id>] light_verify`

Plan p197 (cost: the same work for 15-20% less). In November 155 tasks took 250 extra sessions ($943), and Signal's send-back rate was 32%. Each send-back started a fresh session that rebuilt its context, and many were for things a short check would have caught before delivery. All of this is plain code: the verify queue and runner, the scheduler's relaunch, and an event count. No model, no migration.

## A light check before deliver

`light_verify` is now the project's light check on any landing mode, not only `landing = "batch"`. When a project has one, `deliver --local` and `deliver --pr` of a ship first need a passed light check at the worktree's head (`src/verify/pre-deliver.ts`, called first in `deliver`'s prepare, before any stage moves):

- **Its steps, then the laws step.** The light check now ends with the built-in `flowryn:laws` step, as the full verify does. For Signal the steps would be lint-changed, ui-lint-changed when `ui/**` changed (`when_changed`), and the budgets.
- **Where it runs.** A verify request under the light check's policy and the ref `local:<branch>`, run by the verify runner in its fresh checkout of the head (`deliver.light_queued` event). The queue's drain (`drainVerifyQueue`, `src/verify/start.ts`) starts it with its usual checks (`stillWanted`: the worktree's head unchanged, the config valid; a pending restart and the host check still hold it). A light check whose run's stage holds a `validation` slot (every built-in ship stage does; `inOwnSlot`) goes ahead of the queue and over the pool's cap (`queueHold`/`admitRequest` with `overCap`). The check is the stage's validation, and two delivering ships waiting on the slots the other holds would never start. A run that holds none waits its turn. The request is queued by `queueLightCheck` (`src/verify/queue.ts`), which the landing batch's light check shares.
- **What `deliver` does with it.** It waits up to `PRE_DELIVER_WAIT_MS` (40 s) for the verdict, polling the database. Passed: the delivery goes on, and must be at that same head (`head_mismatch` otherwise: a PR pushed from elsewhere, or a commit made meanwhile). Still running: refused `checks_pending` ("it is running (v12)" or "queued (vq9, 2 of 3)"); the next call waits on the same check and queues no other. A check that did not pass is judged by the landing line's own rules (`verifyVerdict`, `autoRerunAt` and `queueAutoRerun` in `src/verify/route.ts`). A failing step is refused `verify_failed` with the send-back text (the step, its log path and its last lines); the worker fixes it in its own session and delivers again, and the new head gets its own check. A step killed at its deadline runs once more (`verify.auto_rerun`). An error, a review with no verdict or a second timeout is refused for the worker to `report blocked`. The landing line's count of earlier send-backs does not apply: a refusal is not a send-back. A check the queue cancelled (the head moved) is refused `verify_cancelled` with the reason. Where a check stands (queued, running, ended) is read by `checkAtHead` (`src/verify/queue.ts`), which the landing batch's light check shares.
- **Reply time.** `deliver`'s `replyMs` went from 60 s to 110 s, so the light check's wait and the named-head gate's GitHub reads fit before the CLI would spool, and under the 2-minute default of a worker's Bash call.
- **On a batch project** the landing line's own light check of the delivered head finds this pass (same ref, head and policy) and runs nothing again. With the same steps as `verify`, the two share a policy and the batch's full verify can reuse the pass (docs/notes/2026-11-25-skip-a-batch-z7.md).

Choices:

- **In `deliver`, not a separate verb.** A worker cannot skip it, and nothing new is in the contract or the skills. A verb the worker had to remember would be one more instruction, which a send-back proves is sometimes not followed.
- **The verify runner, not the worker's Bash.** The runner already has deadlines, logs, `when_changed`, the laws step and reuse, and its fresh checkout proves the committed head. The worker's own sandbox would need a second runner.
- **No config key for the wait.** 40 s is fixed by the reply time; a longer check is waited on across calls.

## A send-back resumes the worker's session

A worker's slot is freed at delivery and its idle worker retired (docs/notes/2026-11-22-phase-free-the-rn.md). A send-back used to start a fresh session in the same worktree. Now `workerReturnLaunch` (`src/lifecycle/send-back.ts`) asks for a **relaunch**: the scheduler's grant takes the worker slot again, and the worker's own stored session resumes with its task file written again, the send-back text as its stage note, and the prompt "Flowryn restarted you because your task changed, a new stage started or your delivery was sent back. Read <task file> again". It keeps what it knew about the change.

A fresh session only where the stored one cannot take the work (`resumableSession`):

- the run has no stored session, or its transcript was recorded and is gone (Claude prunes old sessions);
- the send-back targets another stage that starts fresh (`fresh = true`, every verifier stage): a reopened gate back to such a stage still gets a new session, so a verifier never sees the builder's reasoning.

A worker that still holds its slot is steered as before, and one that died otherwise resumes as before.

Every send-back (any cause, through `sendBack`) now also appends `run.sent_back` with `cause` (the kind of its own event: `verify.sent_back`, `run.conflict_nudged`, `run.declined`, `run.review_steered`, ...) and `launch` (`relaunch`, `stage`, `resume` or `steer`).

## Send-back rate and hotspots in `flowryn timings`

`flowryn timings <project>` (docs/notes/2026-11-28-a-flowryn-verb-at.md):

- `send_backs` counts every send-back, by its `run.sent_back`, with the causes and how many came back in the worker's own session: `5 of 18 delivered ship runs sent back (28%); 7 send-backs: run.conflict_nudged 3, verify.sent_back 3, run.declined 1; 6 came back in the worker's own session`. A `verify.sent_back` with no `run.sent_back` at the same instant (history from before this change, or a failure steered to a worker still at work) counts as one, caused by verify. Before, only `verify.sent_back` was counted.
- `conflict_hotspots` (only when there are some): the paths named in `HOTSPOT_MIN` (2) or more conflict send-backs of the window's runs, most first, at most 10, with the fix: `ui/budget_test.go 12, DESIGN.md 4: each conflicted in 2 or more send-backs; give it a merge rule (.gitattributes merge=union, or regenerate it after the merge)`.

## Merge hotspots

The brief asked that files which conflict every batch get a union or regenerate merge rule, as Signal's `ui/budgets/*.kb` and `DESIGN.md` have (`merge=union` in Signal's `.gitattributes`). Those rules live in the project's repository, and Flowryn's merges honour them (`git merge`, `git merge-tree`). Changing Signal's repository is out of this plan's scope, so this change only makes the hotspots visible (`conflict_hotspots` above). Signal's current ones were reported to the leader for a Signal task: `tests/ui/golden.json` and `ui/src/api/types.gen.ts` are generated, so they need a regenerate step rather than a union; `tests/ui/check.mjs` may take a union.

## Tests

- `test/unit/pre-deliver.test.ts`: no light check; a pass at the head delivers and queues nothing; a missing check is queued under the light policy and `local:<branch>` and refused pending, and a second call queues no other; a failing step is refused with its last lines; a timeout runs once more (`verify.auto_rerun`), then the worker is told to report; an error is refused for the worker to report and queues nothing; a cancelled check is refused with its reason; an unreadable head is refused.
- `test/integration/pre-deliver.test.ts`, with a real daemon and verify runner: a failing head is refused with the step's lines, the fixed head is delivered once with no send-back, and its check ran the laws step; a check longer than one call is refused as pending and the next call takes its pass.
- `test/unit/freed-worker-slot.test.ts`: a send-back after the slot was freed relaunches the stored session through the grant (same session id, `run.relaunch`, `run.sent_back` with `launch: relaunch`); a gone transcript starts a fresh session; a present one resumes; another fresh stage never takes the stored session; a live worker is steered.
- `test/integration/landing-batch.test.ts`: the retired worker's session comes back on a decline, delivers again (its light check running in its stage's slot while the batch's verify holds the pool) and lands; a batch reuses the pass of the light check before delivery.
- `test/integration/delivery.test.ts`: a decline's words reach the relaunched session's task file.
- `test/unit/stats.test.ts`: send-backs by cause, the resumed count, the legacy count, and the hotspots.
- `test/helpers/fake-harness.ts` now creates its transcript at start, as Claude does, and a resumed fake session whose task file brings a stage note with new `FAKE:` steps runs those first, as a worker rereading its task file would.
