# The second-death recovery test kills the resumed worker, not a late hook's ghost

- Status: done

In verify v3012 (task an-auto-merge-vh) `test/integration/workers.test.ts` "recovery > a second death is a P0 and nothing is resumed again" failed under `FLOWRYN_TEST_JOBS=8` with `timed out after 20000 ms waiting for dead`. It then passed 3 of 3 alone (v3014).

## The cause

The test killed the worker as soon as the run read `busy`, twice. The fake worker's `prompt` hook marks the run busy before its `pre-tool` hook does, so the first kill could land while that `pre-tool` hook was still on its way to the daemon. Under load it landed after the reconciler had claimed the automatic resume. That set the run back from `starting` to `busy` with `resume_count` 1 before the resumed worker existed. The failing run's events show it: an extra `run.liveness` right after `run.auto_resumed` and `run.explained`, before the new `run.pane`.

The test's wait for "resumed and busy" then matched the old worker's hook. Its second kill found no harness in the pane and did nothing. The resumed worker ran its 20 s sleep, so the run never read dead.

A probe reproduced this every time. It held the resumed worker's start (`holdStarts`), then replayed the killed worker's `pre-tool` hook. The old wait matched while the new pane had no harness in it. Plain repetition did not reproduce it: 30 runs beside the full integration suite and 96 runs at 4 files at once all passed.

The daemon's behaviour is right. A hook from the old worker carries the run's token and session, so the daemon cannot tell it from the new worker's. The launcher sets `starting` again when it claims the launch, and the reconciler judges the recorded process, not the hook.

## The fix

`inItsTool` in `workers.test.ts` holds only once the worker is inside its `FAKE: sleep` tool. The run must read busy, and its last hook (`run_evidence`, source `hook`) must be `pre-tool`, recorded at or after this worker's `worker_started_at`. After that hook, the worker sends nothing until its tool ends, so a kill leaves nothing in flight. The second kill also waits until the launcher has recorded the resumed worker (a new `proc_pid`). That way the reconciler finds its death, and a launch failure never does. The test has no new retry, skip or timeout.

## Tests

- After the fix, the test passed 15 of 15 alone and 20 of 20 beside a full `FLOWRYN_TEST_JOBS=8 bun run test:integration`, which also passed (689 of 689).
