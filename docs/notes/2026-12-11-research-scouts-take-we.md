# Research runs take a research slot

- Status: done
- Open: a design waiting on its review keeps its research slot; a design whose build waits gives its slot back but its idle worker stays a live process until the grant
- Config: `[capacity] research`

Seen 2026-12-11: a deep scout (read-only research, one Claude session) waited 7+ minutes, first for a slot of `[capacity] worker` (6, sized for builds with dev instances, Postgres tests and Go builds), then on the host check's Docker VM CPU pressure (32%). Neither limit protects anything a research session uses. The user: "Only when we're committing code and doing testing should we worry about that." Plain code; no model.

## The rule

A run's worker slot comes from one of two pools, by its current stage (`slotPool`, `src/lifecycle/stages.ts`):

- **research**: the stage holds no pools of its own, and the run is a scout (every scout workflow: `scout`, `deep-scout`, `corrections` and any `[workflows]` table a scout runs) or the stage's skill is `flowryn-design`.
- **worker**: every other stage: build, review, qa, verifiers, draft, final, ship, and a scout stage that lists pools (say `docker_env`: heavy work).

A run holds at most one worker slot. A research slot is a worker slot everywhere else: a stage end keeps it (`releaseLeases` keepWorker), a held idle worker's is freed and its worker retired (`freeHeldWorkers`, `workersToRetire`), a delivery, landing, failure, cancel or dead worker releases it, and a resume or send-back that finds one live does not grant another (`workerSlot`, `src/sched/pools.ts`).

Asks were already outside both limits: their own `[ask] max_concurrent`, no host check (`drainAsks`, `src/ask/runner.ts`). Nothing changes for them.

## Moving to building

A run on a research slot whose stage needs a worker slot (a ship's build after its design, a scout promoted into a workflow that builds first, such as `fix`) needs a worker slot at that grant (`neededPools`). The grant takes it like any worker grant (the worker pool, the project's `max_workers`, the heavy host check) and releases the research slot in the same transaction, with its own `pool.released` event (reason "moved to a worker slot"). With no worker slot free the stage waits (`stage begin build` answers `stage_waiting`) and a slot freeing later starts it. A worker slot is never traded back: a send-back to a design stage keeps it.

### Waiting gives the research slot back (a-run-waiting-kj, 2026-12-26)

Seen 2026-12-26: research 9/11 held by designs whose builds waited on worker 7/7, and new research waited about 25 minutes. The user's standing rule: research never waits on cap or host check. So a trade the scheduler refuses for capacity (the worker pool full, the project's `max_workers`, the heavy host check or the Docker disk hold) gives the research slot back once the run's worker is idle (`waitForWorkerSlot`, `src/sched/scheduler.ts`; `freeResearchWhileWaiting`, `src/sched/pools.ts`):

- In one transaction: the research lease is released (`pool.released`, reason "waiting for a worker slot"), `pending_launch` becomes `relaunch` (or `stage` when the session cannot be resumed, `resumableSession`; a launch already pending is kept), and `run.research_freed` {stage, launch} is appended.
- The run then waits on no slot. With a launch pending, the reconciler leaves it to the scheduler (no idle nudge, no automatic resume), so only the grant starts it.
- When a worker slot frees, the grant takes one worker lease in the run's usual turn (its waiting time is kept) and relaunches the idle worker in its own session, as `flowryn release` does for a held run, with the build's steps in its task file.
- Only an idle worker with no unacknowledged steer and no open operation gives the slot back: the refusal under the worker's own `stage begin` call does not, so no worker is stopped mid-turn; the next pass, once it is idle, does. The release kicks another pass, so research refused earlier in the same pass starts at once.
- A worker steered while it waits keeps its turn: the grant waits (`capacity.worker_turn`) until its busy lease ends, then relaunches it.
- `flowryn gate reopen` on such a run relaunches the worker too (`workerReturnLaunch`), so the old process exits before its session starts again.
- A run that finds a worker slot free still trades in one grant (reason "moved to a worker slot").

Open: the idle worker stays a live process while it waits (memory, not a slot); retiring it would need a new reason beside the freed-while-waiting ones and a death branch in the reconciler.

## Config

```toml
[capacity]
research = 4
```

A positive integer, default 4, parsed like every pool (zero, a fraction or a string is `config_invalid` at load). A stage cannot list `research` (or `worker`) in its `pools`. Research slots never count toward `[projects.<id>] max_workers`.

Why 4: each research session is one Claude process with no builds, tests or Docker (roughly 0.5 to 1.5 GB, a guess not yet measured), so 4 at once beside 6 builders stays well inside the 24 GB Mac that swapped at 10 builders on 2026-12-03, and the memory floor below still refuses on a nearly full Mac. The cost: a fifth scout, or a fifth design waiting on its review, waits for a research slot ("raise [capacity] research"), and research sessions draw on the same Claude account quota as builds.

## The host check

A research grant (`GrantWeight` "research", `src/sched/host.ts`) waits only on `memory` (`[capacity.host] min_free_mem_gb`), `mem_free` (macOS system-wide memory free under 20%) and `probe` (a failed reading). It does not wait on load, swap-out, Docker VM CPU or the Mac disk. A research wait's reason and cause name only those holds, never load. The stated needs (`hostNeeds`) are unchanged: a research clause pushed the wait's unblock line past the 200 characters an explanation keeps (verify v2465).

## What shows it

`flowryn capacity` lists `research` among its pools and the fleet capacity line shows `research n/4`: both list every pool in the caps. A waiting scout's reason names the research pool, so the "raise [capacity] worker" advice no longer fires for it.

## Choices

- By kind and stage skill, not a stage config key: the code can decide it, and a key is one more thing to get wrong in a `[workflows]` table.
- Design stages count as research: a design neither commits code nor tests, and the trade to a worker slot is needed anyway for a promoted scout.
- Not the existing "light" weight: light then still waited on Docker VM CPU and load, the holds that kept the scout waiting. Since 2026-12-23 both share the same holds (`SESSION_HOLDS`, docs/notes/2026-12-23-finished-work-lands-8u.md); they stay two weights because only a light grant may take the ship reserve.
- No migration (`pool_leases.pool` is text), no `PROTO` bump (`flowryn capacity` only gains a pool row), no contract revision (`stage_waiting` on `stage begin` already exists).
- Design-panel lenses stay jobs on the worker pool; with that pool full, a run holding either slot, research included, lends it to one lens at a time (`src/panel/runner.ts`), so a design panel never waits on build capacity.

## Tests

- `test/unit/research-pool.test.ts`: which stages are research; a scout starts with the worker pool full and Docker CPU, swap-out, load and disk over their lines; a ship's build in that state waits; a research start still waits on memory, system memory free and a failed reading; the research cap holds and frees; research slots do not count toward `max_workers`; design to build trades the slot in one grant (both events), takes the heavy host check, and with no worker slot free (or a host wait) gives the research slot back once idle, lets a scout start meanwhile and is relaunched on one worker lease in its turn (a busy or just steered worker keeps its slot, and one steered after the release finishes its turn first; a reopened design gate relaunches it; the release kicks a pass; an unresumable session comes back fresh); a promoted scout needs a worker slot to build first; no trade back; keep, free and retire paths; the hold filter, the needs' length, the config key and the stage pools refusal.
- `test/unit/panel.test.ts`: with the worker pool full, a run holding a research slot starts one lens over the cap.
- `test/unit/project-worker-limit.test.ts`, `test/unit/host-check.test.ts`, `test/unit/workflows.test.ts`: updated to the rule (a scout no longer counts toward a project's limit; a scout's grant weighs research; the default pools include research).
