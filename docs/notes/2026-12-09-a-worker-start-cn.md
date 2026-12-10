# A worker start whose git read fails is retried, not failed as an isolation breach

- Status: done

On a loaded host (load ~21) the daemon's own `git rev-parse --git-common-dir` on the project path was cut off, and the worker-start isolation assertion (design section 14) failed and parked a worker that was in the right worktree: "git common dir … is not the project's (unknown)".

## What changed

- `isolationFacts` (`src/lifecycle/hooks.ts`) tries each git read up to 2 more times (`GIT_READ_RETRIES`) when it fails (any non-zero exit, including `runBounded`'s 124/125 cut-off). The reads run at once. While the run's `trust_wedge_ms` from launch has not passed, a retry starts only if a try as long as the last can end before it, so the retries themselves never carry a worker past the wedge into a false `trust_dialog` P1 (a hook that arrives late, or a first try that runs past the wedge, still can). Once the wedge has passed, the retries no longer matter to it and every read gets its full 2 retries. A read that fails every try is an **unreadable** fact, listed in `facts.unreadable`. A check that needs it is skipped; it is never a violation and never a pass.
- A real mismatch fails exactly as before: the cwd outside the run's worktree, a top level that is not the worktree, the primary checkout, a different common dir, a different branch. A violation beside an unreadable fact still fails the run.
- `hook worker-start` with no violation but an unreadable fact: the run is **unverified**. It is not failed and not started: neither `worker_started_at` nor `last_hook_at` is set, so `startedSince` (the trust guard, the reconciler's trust wait) reads it as not started. Its session id is kept. The event is `run.isolation_unverified`, with the facts. The worker process is interrupted and exited, as for a failure.
- The reconciler's existing death path then resumes the worker once from its session (`claimAutoResume`), and the resumed session's worker-start asserts again. If that one fails to read too, the second death leaves the run dead with a `failure_needs_you` item naming `flowryn resume <task>`. The task is not parked.
- A worker-start can arrive before the launcher records the worker's process. `recordWorker` (`src/lifecycle/launcher.ts`) stops the process when the newest worker-start since this launch was unverified (`isolationUnverifiedSince`, `src/lifecycle/runs.ts`), as it already did for a run that ended meanwhile.
- The unverified worker runs until the interrupt reaches it. `flowryn deliver` refuses it (`delivery_refused`) on the same `isolationUnverifiedSince` test, so nothing it delivers lands before it goes.

## Why this path

The other choice was a distinct transient failure the leader resumes by hand. Exiting the unverified worker reuses the death-and-resume path that already exists, adds no state, no migration and no verb, and retries without the leader. Holding the run through the scheduler would leave an unverified worker running while it waits, which the assertion exists to prevent.

## Tests

`test/unit/isolation-assertion.test.ts`: real git over a scratch repo and worktree, with reads made to fail. The project's common-dir read fails once then passes; it keeps failing (unreadable after 3 tries, no violation); cut off at 10 s a try, it stops after 2 so it ends inside the 30 s wedge; a hook that arrives after the wedge still gets every retry; every worktree read fails; a real mismatch still fails; a mismatch beside an unreadable fact still fails; the hook leaves an unverified run running and unstarted. Every row fails on main.

`test/integration/workers.test.ts` "a project git read cut off at worker-start …": the home's git is a wrapper (`tools: ["git = …"]`, which now replaces the home's own git) that answers 124 for the daemon's read of the primary checkout's common dir while a flag file exists. The run goes unverified, not failed; the flag is lifted, and the reconciler's one resume asserts again, starts and delivers. It fails on main.

"an unverified worker's delivery is refused …": the same wrapper, never lifted, and a worker that delivers straight after its worker-start. The delivery is refused, the resume is unverified too, and the run ends dead with `failure_needs_you`, never delivered.

`isolationUnverifiedSince` reads the event log because the run's columns cannot tell "unverified" from "no worker-start yet": both leave the worker not started. It answers a different question from `startedSince`, and only the launcher's race and `deliver` need it.
