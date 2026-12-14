# A refused spooled call is never silent

- Status: done

On 2026-12-14 a worker (ask-answers-the-tw, run r01M9V1X9Y3QY6SJPJVJC1T2ED2) ran `stage done --review …` twice. Both times the CLI printed `spooled: <ulid>` and told it "never retry it", and the design gate never opened. What happened, from `flowryn.db` and `flowrynd.log`:

- Neither call was stuck. Both spool copies were ingested by the next maintenance pass about 40 s later (01M9V2GTGS… at 20:05:27Z, 01M9V3FW28… at 20:22:30Z). Each was refused with `design_page_invalid`: "the page shows 1013 words before anything is unfolded; keep it to 500". The only record was a `spool.rejected` event and the file under `spool/rejected/`. No item or steer was raised, so the worker waited and the leader saw nothing.
- Why they spooled: `stage done` had the worker default reply window, 2 s (`WORKER_TIMEOUTS`). Its prepare asks git for HEAD, and its apply checks and snapshots the review page. With a busy daemon that took more than 2 s, so the CLI gave up and spooled a copy. A refusal is never stored as an idempotent reply, so the socket call left no trace. Its error reached a CLI that had already exited.

The run came unstuck without a new verb. After the leader's steer (m2611), the worker cut the page and ran `stage done` again. That call came over the socket and opened design gate g2404 at 20:34Z, on the daemon's checked copy of the page.

The fix:

- **Refusals are told.** `Gateway.recordSpoolRejection` is the one path for every refused spooled call: refused on ingest, unreadable, a ULID mismatch, or a copy that awaited a failed call still in flight. It now calls `tellSpoolRefusal` (`src/lifecycle/spool-refusal.ts`) in the same transaction as the `spool.rejected` event. The run's worker gets a steer naming the verb, the ULID, the error code, its message and help, and "fix what it names, then run it again". The leader gets a P1 `spool_refused` item. A run that is gone or ended gets neither: only the event, as before. The item closes when its run fails, lands or is cancelled. The event payload now also carries the verb.
- **`stage done` waits longer before it spools.** `replyMs: 30_000`, as `ask` already has. The 300 ms connect timeout is unchanged, so a daemon that is down still spools at once.

Test: `test/unit/gateway.test.ts` "a call that timed out and spooled, then was refused, is never silent". A socket call is still in prepare when its spool copy is ingested, and both are refused. The test fails at the commit before this change.
