# A worker start whose git read fails is retried, not failed as an isolation breach

- Status: done

On a loaded host (load ~21) the daemon's own `git rev-parse --git-common-dir` on the project path was cut off, and the worker-start isolation assertion (design section 14) failed and parked a worker that was in the right worktree: "git common dir … is not the project's (unknown)".

## What changed

- `isolationFacts` (`src/lifecycle/hooks.ts`) tries each git read up to 2 more times (`GIT_READ_RETRIES`) when it fails (any non-zero exit, including `runBounded`'s 124/125 cut-off). A read that fails every try is an **unreadable** fact, listed in `facts.unreadable`. A check that needs it is skipped; it is never a violation and never a pass.
- A real mismatch fails exactly as before: the cwd outside the run's worktree, a top level that is not the worktree, the primary checkout, a different common dir, a different branch. A violation beside an unreadable fact still fails the run.
- `hook worker-start` with no violation but an unreadable fact: the run is **unverified**. It is not failed and not started (`worker_started_at` stays null); its session id is kept. The event is `run.isolation_unverified`, with the facts. The worker process is interrupted and exited, as for a failure.
- The reconciler's existing death path then resumes the worker once from its session (`claimAutoResume`), and the resumed session's worker-start asserts again. If that one fails to read too, the second death leaves the run dead with a `failure_needs_you` item naming `flowryn resume <task>`. The task is not parked.
- A worker-start can arrive before the launcher records the worker's process. `recordWorker` (`src/lifecycle/launcher.ts`) stops the process when the newest worker-start since this launch was unverified (`isolationUnverifiedSince`, `src/lifecycle/runs.ts`), as it already did for a run that ended meanwhile.

## Why this path

The other choice was a distinct transient failure the leader resumes by hand. Exiting the unverified worker reuses the death-and-resume path that already exists, adds no state, no migration and no verb, and retries without the leader. Holding the run through the scheduler would leave an unverified worker running while it waits, which the assertion exists to prevent.

## Tests

`test/unit/isolation-assertion.test.ts`: real git over a scratch repo and worktree, with reads made to fail. The project's common-dir read fails once then passes; it keeps failing (unreadable after 3 tries, no violation); every worktree read fails; a real mismatch still fails; a mismatch beside an unreadable fact still fails; the hook leaves an unverified run running and unstarted. Every row fails on main.
