# Flowryn tells a held or refused ship to merge main

- Status: done
- Open: the same default for a leader's `cancel --until task:<id>` brought back later is not built

The appsec-signal corrections scout (corrections-become-check-6s) found 8 of 11 leader steers in one day were the same words: merge origin/main into your branch and deliver again. Flowryn now sends that instruction itself, in the cases below, from one template (`mergeMainText`, `src/lifecycle/merge-main.ts`):

| Case | Before | Now |
|---|---|---|
| A shared failure's fix lands (`shared-failure link`, docs/notes/2026-12-05-a-red-check-uq.md) | Flowryn sent it back already | Same, through the shared helper; the text names the run's own base (it always said `main`) |
| The leader runs `flowryn release <task>` with no body, and the hold's `--until task:<id>` has landed | Refused: a release needs `--body-file`; a delivered ship whose worker retired got no steer, so the leader declined it | The hold lifts; a running worker is steered to merge main, a delivered ship is sent back as a decline sends it (event `run.merge_main`, `cause: hold`) |
| `flowryn merge` refused with `merge_check_required` and no live auto-merge | Refused; the leader declined with the merge-main words | Refused, and Flowryn sends the ship back to merge main (`run.merge_main`, `cause: merge_check`); the refusal says so and its help is `flowryn show <task>` |
| Auto-merge: main moved under each of `MAX_MERGE_CHECKS` merge checks | Held `merge_check_raced` for the leader | Sent back to merge main; the auto-merge row goes `sent_back` with reason `merge_check_raced` |

## What it names

The text names the branch the run lands on: `origin/<base>`, where the base is the run's own (`dispatch --base`, a stack) or else the project's default branch. Local-only work is told to merge the local default branch, with no fetch or push. The merge step itself is `mergeClause`, which every other merge-base instruction shares (docs/notes/2026-12-28-say-merge-main-5s.md).

## How it reaches the worker

`releaseToMergeMain` (moved out of the shared-failure release) lifts a hold: a `ready` run is released with no steer and sent back through `sendBack`, so a retired worker comes back through the scheduler's grant; any other run is released with the text as its steer (`releaseRun` already re-grants a worker freed while held). `sendBackForMovedMain` sends back a ship only while it is still the delivery the refusal read: `ready`, not held, delivered at the same head, and landing on the default branch (the merge check compares with no other, so merging main would not clear the refusal for a run with its own base); otherwise it writes nothing and the refusal (or the auto-merge hold) stands as before. The send-back is made for a live worker too, not only a retired one: `sendBack` already steers a worker on its slot and relaunches one that is not.

## What stays the same

- A release with a body behaves as before. A bare release is refused unless the hold waits on `task:<id>` and that task has landed (a dropped task did not land: refused). The parked-work item offers `flowryn release <task> (no body: …)` once the awaited task landed (`landedResumeTask`, `src/lifecycle/hold.ts`).
- A hand merge refused `merge_check_required` because GitHub cannot say which main was tested (no `pull_request` run at the head, or none that names a base other than today's main) sends nothing back: main is not known to have moved, and merging it would not clear the refusal.
- With a live auto-merge, a hand merge refused because main moved sends nothing back: the auto-merge runs the merge check (docs/notes/2026-12-09-a-pr-merges-as.md).
- Red checks, a failed merge check (`merge_check_failed`), conflicts, `merge_check_error` and review findings keep their own paths; only `merge_check_required` and `merge_check_raced` reach the send-back.
- Flowryn does not lift a leader's hold by itself when its task lands: the leader held it on purpose; the parked-work item tells it, and a bare release is one word.

## Tests

`test/unit/hold.test.ts` (bare release: steer, send-back of a retired delivered ship, a run with its own base, local-only work, refusals, the parked-work command), `test/unit/merge-check.test.ts` (raced send-back, hand-merge send-back, nothing sent back with a live auto-merge, for a red check or when no run names another main, the stale-delivery guard, a run with its own base), `test/unit/shared-failures.test.ts` (the default branch).
