# Cancel refuses a phase already on main

- Status: done

Law from lesson l85 (2026-11-25): a plan phase merged by hand and then cancelled ended `cancelled`. `hasLanded` (src/lifecycle/plans.ts) counts only a cleaned latest run, so the plan's next phase never started.

`flowryn cancel` now proves the landing first. In its `prepare`, a `ready` run with a delivery is checked with git (`proveOnBase`, src/policy/merge.ts):

- local-only work: the delivered head is on the local default branch (`proveLocal`, as a local merge proves it);
- a PR: the delivered head is on `origin/<base>`, with one fetch of the base when this copy lacks it (`onBase`, src/policy/clean-merge.ts). The fetch runs on `ctx.delivery.fetchGit`, the 20 s deadline the delivery watcher's head fetch uses, so a slow network holds a cancel for seconds, not the 2 minutes of the delivery git.

Proven, the cancel lands the run instead (`landRun`, `merged_elsewhere`; `by: leader` when the leader asked, otherwise a landed item reports it), asks for its cleanup, and replies `run_not_active`: `<task> is already on <base> at <sha>: it landed and cleanup follows; nothing was cancelled`. No cancel operation is recorded and the worker is left to the cleanup. Once cleanup ends the run `cleaned`, the next phase is ready.

Not proven (not on the base, a run not `ready`, no delivery, or git could not say), the cancel goes on as before. A git error is logged, never a refusal.

Rejected: letting `hasLanded` count a cancelled run with a landing proof. It is a synchronous database read used by the scheduler and views, so it would need a stored proof anyway, and a cancelled run on main would still never be cleaned up.

Enforced by `test/unit/cancel-landed-phase.test.ts` (row in AGENTS.md "Rules and their checks"): a two-phase plan, phase 1 delivered and merged by hand into origin's main (and the local-only variant); the cancel is refused and phase 2 waits on nothing. Its control cancels an unmerged phase, and phase 2 still waits.
