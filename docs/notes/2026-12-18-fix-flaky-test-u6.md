# A stalled daemon no longer fails the Pi P0 race test or the urgent dialog test

- Status: done

In verify v2691 two tests failed side by side under `FLOWRYN_TEST_JOBS=8` and then passed 3 of 3 alone:

- `test/integration/races.test.ts` "8. Pi nextTurn never delivers while idle". The log shows `fail --body-file - failed: {"ok":true,"spooled":…}`. The worker CLI waits 2 s for a reply (`WORKER_TIMEOUTS`, `src/api/worker-timeouts.ts`), then spools the call and exits 75. The leader env's `workerCall` treated that as a failure.
- `test/integration/urgent.test.ts` "a permission dialog is open". No `steer.preempt_deferred` was recorded within the test's fixed 3 s sleep.

Both tests failed at the same moment, in two different daemons. So the cause was a machine stall: each daemon answered nothing for more than 2 s. Neither failure came from the behaviour under test. Alone, and with 12 CPU burners beside 5 copies of the serial group, neither failure reproduced in 40 runs.

## The fixes

- `test/helpers/leader-env.ts` `workerCall`: on exit 75 it waits until the call's reply is stored in `idempotency`, then returns that reply. The request reached the socket before the CLI gave up, so it applies once the daemon reads it. Nothing is retried. The spool copy is a duplicate, and the 60 s maintenance pass drops it by ULID.
- `test/integration/urgent.test.ts`: the test now waits for the deferral event instead of sleeping 3 s. The tool reaches its threshold by the daemon's clock, not the test's. A 2 s window after the deferral then checks the absences (no key, one deferral) while the daemon rechecks each second.

## A real race found on the way

While the daemon reads a Pi leader as busy and Pi is already idle, the daemon offers a push as a `continuation`. This happens when a triggered run has ended but its `stop` report is still queued behind `agent_start`. A running turn takes a question batch at once (`leaderPush`), so the batch was offered. The extension's `deliver` then saw Pi idle and you inactive, and started a turn for it. A P1 then woke the leader before `question_batch_ms`. Test 8 could fail this way too, since a P1 seen by the triggered turn breaks "a P1 waits for your message".

`deliver` in `src/bridges/pi/flowryn-leader.ts` now starts a turn only for a push the daemon offered as `trigger`. A continuation that finds Pi idle is declined (`leader.p0_declined`, the offer released). The item rides your next prompt's digest. A P0 declined this way is offered again as a trigger once the turn end is read. Both go through the extension's one hook queue, so a turn end that reaches the daemon is read before the decline. But the extension does not retry a lost `stop` (a daemon down or restarting): the session would read busy until `busy_lease_ms` (10 minutes by default), and each offer would be declined and offered again at once. So a decline that finds Pi idle says so (`idle: true` on `delivered`), and the daemon ends a busy lease still running (`leader.turn_ended`, signal `pi reported idle at a decline`). It does so only for a continuation offered in the turn the session still reads: a decline read after your next prompt started a turn says nothing about that turn, and leaves it running. The next offer is a trigger if you are inactive, so a lost `stop` cannot hold a P0 or spin offers.

## Tests

- `races.test.ts` "8b": plays Pi's late `agent_start` report and opens a P1. The offer is declined, and the P1 is seen only at your next prompt. It fails without the extension change (`leader.p0_delivered`).
- `races.test.ts` "8d": plays a Pi run whose `stop` never arrives and opens a P0. The decline ends the stale busy lease, and the P0 triggers a turn before the lease could expire. It fails without the `idle` report (the P0 waits for `leader.busy_expired`).
- `races.test.ts` "8c": SIGSTOPs the daemon until the worker's `fail` has spooled. The P0 still triggers the idle Pi leader's turn and is presented. It fails without the helper change.
- After the fix, the serial group (races, urgent, question-wake, asks, treehouse-pool) passed 4 of 4, run 4 at once beside 12 CPU burners.
