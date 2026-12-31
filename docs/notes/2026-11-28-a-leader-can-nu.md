# A leader holds a running task: `flowryn hold` / `flowryn release`

- Status: done
- Open: a ship that joined its landing queue before the hold still lands with its batch

When the user wants to look at something before work goes on, the leader used to steer workers to stop, and the idle check kept nudging them ("continue the build"). Now:

```sh
echo "the user wants to see the mockups first" | flowryn hold <task> --body-file -
echo "Continue: the user approved the mockups." | flowryn release <task> --body-file -
```

Both are mutations for the leader and your terminal (`scope: ref`). Code: `src/lifecycle/hold.ts`.

## What a hold does

- `hold` records `runs.held_at` and `runs.held_reason` (migration 72; the reason is untrusted text, sanitized, at most 500 chars, "no reason given" when empty), appends `run.held`, resolves the run's open `worker_stalled` / `worker_idle` pointers, and sends the worker one end-turn steer: stop, start nothing new, the next instruction comes as a steer. A run already held, or one that ended, is refused.
- While held:
  - The turn-end guard and the idle nudge read the hold as a rightful wait (`waitBesidesOwnJobs` returns "held by the leader"; `waitingOnOthers` is true), so there is no turn-end reminder, no idle nudge, no `worker_stalled`, and no `worker_idle` pointer.
  - No automatic channel passes its review gates: the autonomy pass skips a held run (it is not parked either); the validator's eligibility (`validatorRefusal`) refuses it and the evidence gate's (`evidenceRefusal`) waits, both when picking a gate and again on a round's verdict, so a round that was running when the hold came only advises and never sends the held worker back (that advised round counts neither as a round used nor as one that left the stage to the user, so after the release the automatic pass can still come); and `recordGatePass` refuses any non-human channel with `task_held` as a backstop. You can still pass it yourself (`flowryn approve`, the board, the review page).
  - A held ready ship does not join its landing queue by itself, and unattended mode starts no merge of it. Nor does the away validator: `awayMergeRefusal` refuses a held run, both when it picks a round and on that round's verdict, so a merge round that was running when the hold came only advises (no approval, no merge, no send-back), and that advised round does not count against `validator_rounds`. An entry already in the queue goes on.
  - No plan phase it blocks starts: `phaseReadiness` (`src/lifecycle/stacks.ts`) is not ready while a blocker's latest run is held, even after that blocker landed, so `autoDispatch`, the queue view, the phase waits and `flowryn dispatch --task` all agree (dispatch refuses with `task_held`, naming the release).
  - The scheduler grants it no stage or launch (its candidates leave held runs out), so a gate you pass yourself does not steer the worker into the next stage; `release` resets a waiting run's `waiting_since` to the release, kicks the scheduler, and the waiting stage starts. A held run is not counted as waiting for capacity: no `capacity_wait` alarm or capacity wait, and `flowryn capacity` and the capacity line leave it out.
  - Once its worker is idle and has acknowledged the hold, the scheduler frees its worker slot and stage pools and retires the worker (docs/notes/2026-11-22-phase-free-the-rn.md). The worktree is untouched.
- `release` needs the instruction in `--body-file -` (except on a hold whose `--until task:<id>` has landed: docs/notes/2026-12-26-a-held-or-jk.md), clears the hold, appends `run.released` (with `held_ms`), and steers the worker with the instruction. A held run whose worker has ended, with no launch pending, is released with no steer: it ended since, or it was a delivered ship whose worker the scheduler retired on its freed slot, so a steer would reach no one (a send-back needs a fresh worker: `flowryn decline`, or that bare release). One whose slots were freed while held asks for a `relaunch` (`run.released` carries `launch`): the scheduler's grant takes the slots again and resumes the worker's own session, which then reads the steer. A stage note still to be delivered gets the instruction too, at its end, and `--lift-cap` releases a cost-cap hold (docs/notes/2026-12-31-a-task-past-q7.md).

## Where it shows

- `flowryn fleet`: the task's `needs` cell reads `held: <reason>` (first, before any other need).
- `flowryn show <task>`: a `held` line with its age and the release command.
- The briefing: a "Held by the leader (N)" section, each task whose latest run is held, with its reason and `next: flowryn release <task> --body-file -`. A hold on a run that a newer run of the task replaced does not show. A daemon hold for a shared red check shows under "Shared red checks" instead (docs/notes/2026-12-05-a-red-check-uq.md).

## Choices

- The hold lives on the run, not as a backlog `hold`: an in-flight task's backlog hold is already used by blocking questions, decisions and watches, and their answers unhold it, which would silently lift the leader's hold. A queued task is still held the backlog way.
- The rule is read where each automatic actor decides (one `isHeld` predicate), and `recordGatePass` refuses non-human channels so a pass that races a hold still cannot land.

## Tests

`test/unit/hold.test.ts`: hold and release (reason, one end-turn steer, events, refusals, sanitized line), no idle nudge while held and the nudge back after release, the gate refusal by channel and through `recordGatePass`, a plan successor that waits on a held blocker even once it landed, the briefing section (and no entry once the task was re-dispatched), and a held run that the scheduler grants nothing (and raises no capacity alarm for) until release. `test/unit/away-merge.test.ts`: a held ship is refused, and a merge round held mid-call only advises and uses no round. `test/unit/evidence-gate.test.ts` also covers an evidence round held mid-call: it advises, and after the release the next round passes the gate. `test/unit/gate-validator.test.ts` and `test/unit/evidence-gate.test.ts`: a held run is refused by the validator and waits at the evidence gate. `test/integration/autonomy.test.ts` "a task the leader holds": under an autonomy grant a free task's design review passes while the held one stays open and unparked, `flowryn fleet` shows the hold, and after `flowryn release` the held one passes.
