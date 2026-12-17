# The verify queue wait no longer walks the queue's history

- Status: done
- Open: a git call cut off by its deadline is still reported by the launcher as "not a git worktree root" / "git cannot read"; the stall that caused those is gone, the message is not changed here

## The stall

On 2026-12-17 flowrynd held its socket for most of 11:12-11:18 and 14:06-14:47 local time (16:10-16:18 and 19:06-19:47 UTC); every CLI call hit its 30 s deadline. `flowrynd.log` shows one statement back to back, 184 times, 13-28 s each:

```
db: slow statement 24964 ms, 3 params: SELECT q.verification_id FROM verify_queue q WHERE q.state = 'started' AND q.verification_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM verify_queue a WHERE a.verification_id = q.verification_id AND a.state = 'started' AND (a.rank, a.requested_at, …) < (?1, ?2, ?3))
```

It is the waits pass (`lineVerifyWait`, src/reconcile/waits.ts): which running verifications are ahead of the first queued request. A `started` request never leaves that state, so `verify_queue` held 20,307 of them. Plan:

```
SEARCH q USING INDEX verify_queue_order (state=?)
CORRELATED SCALAR SUBQUERY 1
SEARCH a USING INDEX verify_queue_order (state=? AND (rank,requested_at)<(?,?))
```

For every started request, every started request ahead of the first in line: about 20,000 × 20,000 rows when the first request has rank 0 and a recent time (a ship's verify, the usual case). With only `verify_queue(verification_id)` and no statistics, SQLite picked `verify_queue_order` for the subquery. bun:sqlite runs on the daemon's one JS thread, so nothing else, the socket included, ran meanwhile.

17,635 of those rows come from one runaway on 2026-11-25: a landing batch's light check (light policy) was made to follow a running full verify of the same ref and head (`drainVerifyQueue`'s first `followRunning` used today's full policy for every request). The batch looks for its light check under the light policy (`checkAtHead`), found none, and queued another on every pass: 11,988 requests on v1416 in 14 minutes, 5,647 on v1367.

## The fix

- For each verification `runningVerifications` returns (a handful), one statement asks whether all its started requests are behind the first in line:

  ```sql
  SELECT EXISTS (SELECT 1 FROM verify_queue q WHERE q.verification_id = ?4 AND q.state = 'started')
     AND NOT EXISTS (SELECT 1 FROM verify_queue a WHERE a.verification_id = ?4 AND a.state = 'started' AND <ahead>) AS behind
  ```

- Migration 86 `verify-queue-follows`: `verify_queue_follows(verification_id, state, rank, requested_at)` replaces `verify_queue_verification(verification_id)`. With an index on `(verification_id, state)` alone SQLite still took `verify_queue_order` for the ahead subquery; with rank and requested_at in it both subqueries seek by verification. `requestOf` (`verification_id = ? AND state = 'started'`) uses it too.
- Which verify a request starts under (a merge check's merge_verify, a light check's light_verify, else the project's) is one helper, `startConfig` in src/verify/start.ts. `stillWanted` starts with it and the drain's first `followRunning` follows under its policy, so a light check follows only a running light check of its ref and head. The runaway cannot recur; its rows stay (history), and the statement no longer reads them.

Plan after, per running verification:

```
SCAN CONSTANT ROW
SCALAR SUBQUERY 1
SEARCH q USING COVERING INDEX verify_queue_follows (verification_id=? AND state=?)
SCALAR SUBQUERY 2
SEARCH a USING INDEX verify_queue_follows (verification_id=? AND state=? AND (rank,requested_at)<(?,?))
```

## Timings on a copy of the live database (2026-12-17 14:49)

| | Before | After |
|---|---|---|
| The statement, first request at rank 0 now | 16,449 ms | 0.2-0.6 ms warm, 107-277 ms cold |
| Same, as if v1416 (11,988 requests) were running | (same walk) | 0.01-0.24 ms |
| `collectWaits` (the whole waits pass), 3 runs | 23,017 / 37,258 / 32,453 ms | 196 / 52 / 69 ms |
| Migration 86 | | 208 ms |

The copy was taken with `cp` of the database and its WAL into the run's temp dir and deleted afterwards.

## The socket while a pass runs

Every statement runs on the daemon's one thread, so a slow pass holds the socket for as long as it runs; no new process or worker thread was added. The request path stays responsive by keeping each pass's work bounded: this pass's queue reads are now proportional to the running verifications' own requests, not to the queue's history. The existing slow-statement log (`db: slow statement`, docs/notes/2026-12-15-the-daemon-stops-uw.md) names any statement that grows again.

## The pool worktrees that "exist but are not a git worktree root"

They share the cause. `runBounded`'s deadline is a wall-clock `setTimeout`; when two blocking statements ran back to back past a git call's 30 s deadline, the timer fired as soon as the loop came back, before the exit was read, and the call returned 124. The launcher reads any non-zero `rev-parse` as a broken worktree: flowryn-8 and box-12 were leased at 19:21:43, the statements ran 16.5 s and 15.7 s, and the launch failed at 19:22:16 (33.5 s); appsec-signal-1's "git cannot read" at 19:18:19 followed statements of 25 s and 23 s. All three are healthy worktree roots now (`git rev-parse --show-toplevel`). No pool repair was needed.

Other statements the log named that day (`intents` pending, `verifications` running or failed, `explanations` cleanup) ran 0.5-2 s only while the host was swapping; they are not the stall and are left.

## Tests

- `test/unit/waits.test.ts` "at today's scale …": 20,000 started requests (12,000 of one finished verification), one running verify ahead of the first request and one behind. It records the statements `collectWaits` runs and asserts the follows statement seeks `verify_queue_follows` for both subqueries and never walks `verify_queue_order (state=?)`; the wait's deadline still counts only the verify ahead. Before the fix it fails (and spends 6 s in the old statement).
- `test/unit/verify-queue.test.ts` "a light check never follows a running full verify …": a full verify of `local:t1` runs; a light check of the same head starts its own verification under the light policy. Before the fix it followed the full one.
