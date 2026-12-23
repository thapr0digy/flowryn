# Finished work lands while the host is busy

- Status: done
- Open: the user's `[workflows.auto]`, `[workflows.signal]` and `[workflows.signal-ui]` tables still name `pools = ["validation"]` on ship, so a direct-PR ship there waits for a validation slot behind verifies (a config edit, reported to the leader, not code); `flowryn gate reopen` on a ship that holds the reserve keeps its worker slot, so the reopened stage runs on it until a slot frees (still at most `cap + 1`)

On 2026-12-23 the Mac (24 GB, 18 cores) swapped out 80 to 250 MB/s with 6 appsec-signal workers. Four finished PRs waited 18 to 61 minutes in their ship stage ("full: worker", then "host check") while design and build stages held all 6 worker slots. Grant order already tries the stage closest to shipping first (`grantOrder`), but that helps only once a slot frees and the host check passes. Shipping is light, and landing it is what frees worktrees and load.

## The rule

- **Which grants are light** (`grantWeight`, `src/lifecycle/stages.ts`): a ship run's last stage when stages come before it, on any delivery mode but no-mistakes, whatever launch it waits for (a live worker's next stage, `stage`, `relaunch` or `resume`). Its worker pushes, opens or updates the PR and hands it on; its verify is a job with its own host check and validation slot. A one-stage ship workflow's only stage is the whole task, build and tests, so it stays heavy; a first launch only happens at stage 0, so it is heavy by the same rule. A delivered ship sent back to the same stage (`wasSentBack`, its `run.sent_back` event: a red verify, a conflict, review feedback, `flowryn decline`) is fix work that edits, builds and tests, so it is heavy too, and so is a resume of it. A ship moved to its `safeguard_account` asks for the same stage again without being sent back, so it stays light.
- **What a light grant waits on** (`holdsFor`, `src/sched/host.ts`): memory, the system memory free level and a failed reading (`SESSION_HOLDS`), as a research grant. Not load, swap-out, the Docker VM's CPU or a low Mac disk.
- **The reserve** (`SHIP_RESERVE = 1`, `src/sched/pools.ts`): a light grant that needs a worker slot may take one over `[capacity] worker`. Its project's `max_workers` stays a hard limit: the user set it for that project. A light grant is allowed while live worker leases are under `cap + 1`, every other grant while under `cap`. So the pool never holds more than `cap + 1` through this rule: once a ship holds the reserve, a second ship waits like any start, and a build waits until live leases are back under the cap.
- **One place reads the limits** (`grantLimits`, `src/lifecycle/stages.ts`): the grant's weight and its pool caps. The scheduler's checks (`tryGrant`), the transaction's re-count (`activateStage` into `grantLeases`) and `flowryn capacity`'s wait reasons all read it, so they never disagree. Two light grants racing for the reserve both re-count in their immediate transactions; the second throws `OverCapacity` and waits with `capacity.pools_full`.
- Refusals name the configured limits, so a wait behind the reserve reads `worker 2/1`. The stated needs list load, the Docker VM's CPU, swap-out and the Mac disk under `heavy starts`, and only a heavy grant's wait shows the load.

## `flowryn capacity`

The `pools` rows keep `used` and `cap` as configured; the worker row can read `7/6`. A `ship_slot` line says whether the reserve is free (`free: a ship stage may take 1 worker slot over the cap`) or held by a ship stage over the cap (`in use: worker 7/6`). A review panel's lens on a borrowed slot (docs/notes/2026-11-28-phase-fan-out-p9.md) is not the reserve in use, but a ship still waits for it: `not in use, but a ship stage waits: other work is over the cap (worker 7/6)`. A waiting run's `why` uses its own grant's limits and holds, so a light ship under swap alone reads `next pass`, not `host check`.

No config key (the code decides the reserve, and more than one over the cap on a swapping host is what the cap exists to stop), no verb, no migration, no `PROTO` bump (a read verb gains a field), no contract revision.

## Rejected

- A separate `ship` pool with its own cap: a new pool, a config key, and every path that keeps, frees, retires or trades a run's one worker slot would learn a third slot kind. The reserve gives the same bound with one constant.
- Pre-empting or pausing a build to make room: kills work in progress and needs a resume path per stage.
- Skipping the pool cap for every ship: every ship could start at once; the cap plus one is the hard bound.
- Only lifting the host check: helps a ship whose worker keeps its slot, not one that needs a slot again (its worker died, or the leader held and released it).

## Tests

`test/unit/research-pool.test.ts` "the scheduler's grant": with the pool full of a build and the host failing on swap-out, load, VM CPU and disk, a ship stage resumes on the reserve; a second ship waits `capacity.pools_full` naming `2/1`; a build waits while the reserve is in use, even once the build's slot frees; memory and a failed reading still hold a ship; a no-mistakes ship, a one-stage ship workflow and a delivered ship sent back stay heavy; a ship moved after a safeguard stop stays light and still shows as holding the reserve. The first four fail before this change. `test/unit/project-worker-limit.test.ts`: a ship's resume waits at `max_workers`. `test/unit/host-check.test.ts` "light grants" and `test/unit/explanations.test.ts`: the holds and the wait's reason. `test/unit/capacity-view-order.test.ts`: `ship_slot` (free, held by a ship, a borrowed panel slot) and the honest worker count.
