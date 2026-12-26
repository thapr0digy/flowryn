# Flaky release-runner deadline test

- Status: done

`test/unit/project-release.test.ts` "a command past its deadline is ended, reported as such, and the next still runs" failed once in a loaded `FLOWRYN_TEST_JOBS=8 bun run test:unit` (verify v3762) and passed alone at the same head.

Cause: `runRelease` gives every command the same `timeoutMs`, and the case set it to 300 ms for both scripts, counted from spawn. The second script, `next`, is freshly written, so its first exec on macOS can wait on syspolicyd, and a loaded host delays it further; past 300 ms it was cut off before `touch`, and the marker was missing. The failing run's 1610 ms matches that: 300 ms for `slow`, 1000 ms of drain (the shell's orphaned `sleep` held the pipe), then 300 ms more for `next`. A scratch run with `next` 400 ms slow to start gives `timedOut` for both and no marker.

Fix (test only): the case runs under `fromReady` (`test/helpers/ready.ts`), which starts each deadline once the tool has written its pid. `fromReady` now takes an options object, `{ capMs, consume }`. `consume: true` removes the pid file once a call has seen it, so a later call in the same work (`next` here) gets no deadline before its own exit or the cap. `slow` writes `slow.pid` and its deadline starts from there. `slow` now `exec`s its `sleep`, so the SIGTERM ends the process holding the pipe and the drain second is gone. The case also checks that `next` itself succeeded without a deadline. No retry, skip or longer timeout.

Not reproduced in 25 runs under 12 busy loops or 40 runs beside the full unit suite before the fix; the cause was shown by the timing and the scratch run.
