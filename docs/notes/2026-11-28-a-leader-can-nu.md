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
  - No automatic channel passes its review gates: the autonomy, evidence and validator passes skip a held run (it is not parked either), and `recordGatePass` refuses any non-human channel with `task_held` as a backstop. You can still pass it yourself (`flowryn approve`, the board, the review page).
  - A held ready ship does not join its landing queue by itself, unattended mode starts no merge of it, nor does the away validator. An entry already in the queue goes on.
  - No plan phase it blocks starts: `phaseReadiness` (`src/lifecycle/stacks.ts`) is not ready while a blocker's latest run is held, even after that blocker landed, so `autoDispatch`, the queue view, the phase waits and `flowryn dispatch --task` all agree (dispatch refuses with `task_held`, naming the release).
  - Leases, worktree and capacity are untouched: the run keeps its slot as any idle worker does.
- `release` needs the instruction in `--body-file -`, clears the hold, appends `run.released` (with `held_ms`), and steers the worker with the instruction. A held run that has ended since is released with no steer.

## Where it shows

- `flowryn fleet`: the task's `needs` cell reads `held: <reason>` (first, before any other need).
- `flowryn show <task>`: a `held` line with its age and the release command.
- The briefing: a "Held by the leader (N)" section, each task with its reason and `next: flowryn release <task> --body-file -`.

## Choices

- The hold lives on the run, not as a backlog `hold`: an in-flight task's backlog hold is already used by blocking questions, decisions and watches, and their answers unhold it, which would silently lift the leader's hold. A queued task is still held the backlog way.
- The rule is read where each automatic actor decides (one `isHeld` predicate), and `recordGatePass` refuses non-human channels so a pass that races a hold still cannot land.

## Tests

`test/unit/hold.test.ts`: hold and release (reason, one end-turn steer, events, refusals, sanitized line), no idle nudge while held and the nudge back after release, the gate refusal by channel and through `recordGatePass`, a plan successor that waits on a held blocker even once it landed, and the briefing section. `test/integration/autonomy.test.ts` "a task the leader holds": under an autonomy grant a free task's design review passes while the held one stays open and unparked, `flowryn fleet` shows the hold, and after `flowryn release` the held one passes.
