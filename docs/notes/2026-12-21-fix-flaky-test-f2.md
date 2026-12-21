# A fleet's restartDaemon really restarts the daemon

- Status: done

In verify v3036 (task fix-flaky-test-hf), `test/integration/review-open.test.ts` "away from the Mac: the page is deferred, ... and it opens once when you are back" failed under `FLOWRYN_TEST_JOBS=8` after 33.4 s. It then passed 3 of 3 alone (v3037).

## The cause

`restartDaemon` in `test/helpers/fleet-env.ts` started a new daemon without stopping the old one. The new daemon was refused at once (another flowrynd holds the state lock), but `startDaemon` returned anyway, because the old daemon still answered the socket ping. So no restart happened.

The away test removes the at-Mac file and expects a daemon start to offer the deferred page again. With no new start, only the old daemon's deferred recheck (`DEFERRED_RECHECK_MS`, 30 s after the deferral) could open the page, and the test waited 30 s for it. Those two 30 s clocks raced. Alone the recheck usually won by a few seconds, which is why the test took about 33 s every time. Under load it lost.

The first review-open test ("once the gate's poll runs...") and `after.test.ts` "a fired watch survives a daemon restart" had the same false restart. They passed only because nothing in them needed a new daemon.

## The fix

`restartDaemon` stops the running daemon (SIGTERM, then it waits for the exit) before it starts the new one, as the leader env's `restartDaemon` already did with kill -9. A daemon a test already stopped or killed is left as it is. Both review-open restarts now check that a second `daemon.started` event exists, so a false restart fails at once. The test has no new retry, skip or timeout.

## Tests

- On the old helper the new check fails in both review-open restarts (`Expected: 2, Received: 1`).
- After the fix, review-open passed 5 of 5 alone. The away test now takes about 2 s instead of 33 s. It also passed 3 of 3 while every other `restartDaemon` caller's file ran beside it (after, operations, outages, idle-worker, workers, harness-gate, no-silent-waits, run-tmp, asks, gate-questions, mid-turn-prompts). All of them passed.
