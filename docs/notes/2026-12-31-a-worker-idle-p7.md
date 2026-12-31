# A waiting worker stops its leftover jobs, and the idle split stops blaming jobs for steer wakes

- Status: done
- Open: the F1 "after" figure on new runs (read `flowryn cost` once a week of runs has the rule)

Follow-up to docs/notes/2026-12-31-a-worker-s-b7.md, which left F1 (a leftover background job wakes a worker idle at a stage wait) and F2 (the builder's relaunch after a 5 to 60 min wait) out. Measuring first changed F1's size: most "background job" idle wakes were Flowryn's own steer waiter. Plain code throughout: a string test, a database read and a fixed line; no model.

## The idle split counted steer wakes as job wakes

Flowryn's steer waiter (the worker's asyncRewake Stop hook, `hook wait-steer`) wakes an idle Claude worker by exiting 2. Claude writes that wake as a `<task-notification>` too, one with only `<summary>Stop hook feedback</summary>` and the steer in a system reminder, no job:

```
<task-notification>
<summary>Stop hook feedback</summary>
</task-notification>
<system-reminder>
Stop hook blocking error from command "Stop": Flowryn: steer m2652 from your leader is waiting. ...
```

`waitKindOf` (src/cost/transcript.ts) called every `<task-notification>` a background job. Now a prompt counts as a background job only when its notice names one (`<task-id>`); the waiter's wake is a new turn, as a steer always was. A queued prompt holding both a job's notice and the waiter's still names the job, so it stays a background job. `DRIVERS`, the `cost.day`/`cost.week` events and the `idle_misses` shape are unchanged.

Over 2026-12-15 to 12-31 (all projects, the report's own miss rule), "background job" idle misses were $107.87 (177). Of those, $101.70 (167) were steer-waiter wakes and $6.17 (10) real job ends. The first fix's `flowryn cost --project flowryn` figure for background jobs ($27.59, 43) has the same mix.

## F1: stop a leftover job when the next stage waits

The background hold (src/lifecycle/background-hold.ts, docs/notes/2026-11-27-a-worker-cannot-w5.md) keeps a worker's turn open while its own background Bash job runs, and stands aside for any other rightful wait. A worker whose next stage waits for its grant (`stage_waiting`) has handed its stage off, so a job it left running only wakes it later, often after the cache lapsed.

- New case in `holdTurnEnd`: when the worker's one wait is its next stage waiting (`onlyStageWaiting`, src/lifecycle/turn-end-guard.ts: the run is running and not held, its stage is waiting, and no question, dialog or end-turn steer holds it; the launch that stage will use is part of the stage wait), its own running Bash jobs that Claude named are not awaited but stopped. The Stop is answered with `backgroundStopLine` (src/harness/contract-text.ts): "Do not end your turn yet: your next stage is waiting, and your background job (Bash b1, started 3m ago) is still running, and its end would wake you after the prompt cache has lapsed, which re-writes your whole context. Stop it with TaskStop (task_id b1), then end your turn: a steer starts the stage."
- It is a hold event (`run.background_hold`) with `reason: "stage_wait"`, so the hold's bounds apply unchanged: 3 holds in a row (`HOLD_MAX_REFUSALS`) and 60 min from the job's start (`HOLD_CAP_MS`), each release a `run.background_hold_released` event. Any other wait (a question, the leader's hold, a steer that said end the turn, the run past running) still wins.
- A job with no Claude id is left out there: TaskStop needs the id.
- Why stop at the turn end rather than drop the job's notice while the stage waits: blocking the waking prompt is not proven to save the model call, the job's end would never reach the transcript (so the job would look alive into the next stage), and a notice queued beside a steer would be lost. Why not have Flowryn kill the process: Claude's background shells are not Flowryn's processes (no `owned/` record), and finding one means guessing from process listings. The worker's own TaskStop reaches only its own session's tasks, so Flowryn stops nothing itself.

Size, same window: real job wakes at a stage wait were $3.37 in re-writes (6 wakes), about $6 counting each whole wake. After the rule, the stage-wait share of "background job" idle misses should be about zero on new runs.

## A stopped job is an ended job

Claude writes no `<task-notification>` for a job stopped with TaskStop (spike c19, docs/m0-verdicts.md). Its result's transcript line carries `"toolUseResult":{"message":"Successfully stopped task: <id> (<command>)", ...}`. `endNotice` (src/lifecycle/background-jobs.ts) now reads that as the job's end (`run.background_ended` with status `stopped`); the match is on the unescaped `toolUseResult`, so a command that only mentions the words never matches, and the id must end there, so job b1 never matches b12. This also fixes the active-stage hold, whose line already said "If you no longer need it, stop it with TaskStop": a stopped job used to keep holding until the refusal bound.

## F2: relaunch after a 5 to 60 min wait (measured, no change)

Same window and reader; a relaunch is a `run.worker_started` with source resume, its gap measured from the session's last main response, its stretch up to the run's next stage request, done, delivery or worker start.

| | n | first write | first-write $ | to stage end | responses |
|---|---|---|---|---|---|
| relaunch under 5 min | 488 | 6.8k (warm) | $0.03 | $1.58 | 33 |
| relaunch 5 to 60 min | 574 | 135.7k | $0.62 | $1.40 | 18 |
| of which ship | 448 | 139.8k | $0.62 | $1.06 | 11 |
| of which build | 100 | 126.5k | $0.63 | $2.51 | 39 |
| relaunch over 60 min | 443 | 126.7k | $0.61 | $1.63 | 22 |
| fresh ship session after build (nothing to fix) | 231 | 24.3k | $0.10 | $0.33 | 13 |

- Every 5 to 60 min ship relaunch is a send-back (over the window: verify 335, declined 167, red CI 111, conflict 74, review steer 66, shared failure 14).
- A fresh session would save at most the first-write difference ($0.52) and the carried reads, and only where it needs no code context. A send-back needs it: November's fresh send-back sessions cost $3.77 each (docs/notes/2026-12-02-fewer-send-backs-uv.md), against $1.06 (ship) and $2.51 (build) for a relaunch today. The fresh-ship $0.33 is the floor for a stage with nothing to fix, not a send-back.
- No measured saving: resuming stays the default. Total first writes in the band were $354 over 16 days; that is the price of keeping context.

## Left for later

- Steer wakes after a rightful wait (a gate, a question, an active stage the worker ended its turn in): $101.70 of idle re-writes in the window, the largest idle source left. They wait on people and verifiers; only a longer cache would save them, which stays off (1.6 times the price of every write).

## Tests

- `test/unit/background-hold.test.ts`: a stopped job no longer holds (and a mention or a longer id does not count); the stage-wait stop line and its `stage_wait` hold; two jobs; a stop lets the turn end; the same refusal and cap bounds; no hold for a job with no id; every other wait still wins.
- `test/integration/turn-end-guard.test.ts`: through the real hook, a worker whose ship stage waits for the one validation slot gets the stop line, stops its job (`FAKE: bg-stop`, test/helpers/fake-harness.ts) and goes idle with the job ended `stopped`.
- `test/unit/cost.test.ts`: the steer waiter's wake is a new turn, in a user line and a queued command; a queued job notice beside it stays a background job.
- Spike c19 (live): `spikes/claude/c19-taskstop-no-notice.sh`.
