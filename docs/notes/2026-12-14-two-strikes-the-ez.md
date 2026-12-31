# Two strikes: the same failure twice holds the task

- Status: done
- Open: not yet seen live; the review panel and the light check before deliver are unchanged (see below)

If the same work fails twice the same way, another try rarely helps. Each send-back costs a session (November: 250 extra sessions, $943; docs/notes/2026-12-02-fewer-send-backs-uv.md). Now each send-back loop stops on an identical second failure and gives the leader one item with both failures. A different second failure is sent back as before. It is plain matching over what each loop already records: no model, no migration, no new kind of hold.

Each loop keeps its own way of stopping; the rule makes it stop one round sooner when the repeat is identical.

| Loop | Same check, same way | On the second identical failure |
|---|---|---|
| Verify (auto-merge, landing, a leader's `flowryn verify`) | the same verify step after its send-back | escalates, as it already did (`routeVerifyOutcome`, src/verify/route.ts); the detail now also names the earlier verification: `the same step failed after its send-back at <head> (verify v12)` |
| Claim verifier stage | the same set of failed claim ids in the two newest failed rounds since the stage's last gate decision | its review gate opens now, not after three failed rounds: detail `the same claims (c1, c2) failed in 2 rounds in a row`, `claims.escalated` payload `repeat` |
| A delivered PR's checks | every red check signed (src/forge/failure-signature.ts) and the `{check, key}` set equal to the PR's previous red head's | a daemon hold on the run and one P1 `failed_twice` item naming both heads and the failing lines |

## Claim verifier

`failedStreak` (src/claims/store.ts, replacing `failedRoundsInARow`) returns the failed rounds in a row since the last gate decision, newest first; `repeatedFailedClaims` compares the two newest rounds' failed claim ids. `stage done` of a verifier stage opens the existing page-less review gate on a repeat, as on the third failure in a row. The leader (under an autonomy grant) or the user passes it, or sends it back to build with words; a send-back at the gate starts a new streak, so the next failure goes back to build as a first one. In the 2026-12-14 backup, 13 of 35 consecutive failed-round pairs failed exactly the same claims.

## A delivered PR's checks

`sameRedTwice` (src/reconcile/two-strikes.ts), read in `applyPrObservation`'s red branch after the shared-failure handling and before the `checks_red` raise. It matches when:

- no check at this head is still pending (a red read comes as soon as one check fails; an early one may not be the head's whole failure, so it raises `checks_red` as before and the settled read is judged);
- every red check at this head has a signature in `check_failures` (a check that is not a GitHub Actions job, or whose log could not be read, makes the head not comparable: `checks_red` as before);
- the newest `pr.check_failures` record of the PR at another head is red (an empty record is a green read between them: not consecutive) and every red check it names has a signature, as at this head (the record's `red` names are appended whenever they change at a head), and that head was not red on main's shared failure (`redForSharedAt`: held for one, or sent back to merge main for one);
- the two `{check, key}` sets are equal (an extra or a missing red check, or another failing line, is a different failure);
- this head is not the daemon's carry of that head (a clean merge of main, `delivered.carriedFrom`).

The previous head is judged by its last read, which may have had checks still pending when the leader sent it back (a send-back stops the PR's reads). A check pending there that would have failed is not known, so the second head can be held as a repeat of a head that also failed elsewhere; the leader's decline lifts that hold with its words.

Consecutive means the PR's previous red head however the worker got there: a decline, a steer, or its own push.

`holdTwice` appends `pr.checks_twice` (`pr`, `heads`, `failures`), holds the run with `holdRun` by `two-strikes` (a worker still in its slot is steered to stop; a retired one gets nothing), and opens one `failed_twice` item: `PR checks failed the same way twice (at 1111aaaa, then 2222bbbb; what assumption did both fixes share?): <title> (<project>): unit: fail web/src/login.test.ts > signs in; held: flowryn decline <task> --body-file - with a different approach (lifts the hold), or flowryn cancel <task>`. While held, later red reads raise nothing (the existing held guard). `failed_twice` is a P1 action item and in the away wake list.

The way on:

- `flowryn decline <task> --body-file -` lifts a two-strikes hold (`run.released` by the caller) and sends the run back with the words, as any decline does (a leader's is held again when the task is past its cost cap: docs/notes/2026-12-31-a-task-past-q7.md). A decline is the leader's verb for a red PR, and putting the send-back in `flowryn release` would have made hold.ts import send-back.ts, which imports stages.ts, which imports hold.ts.
- `flowryn release <task> --body-file -` lifts it with nothing sent back (the PR stays red and delivered); `releaseRun` now resolves `failed_twice`.
- A green read of the PR (a re-run passed) lifts it with nothing to redo (`liftTwice`).
- A send-back, a redelivery or a landing resolves the item with the others; a counted send-back past the task's cost cap also replaces the hold with the cap's (docs/notes/2026-12-31-a-task-past-q7.md).

## Not changed

- **The review panel** (the fix workflow's send-back stage). Its findings are written afresh each round: in the 2026-12-14 backup, 0 of 69 consecutive major-round pairs shared a finding's text, and 37 shared only a file, mostly with different problems. No deterministic key exists; a stable finding id carried by the panel lead from round to round would be the way, later.
- **The light check before deliver** is a refusal in the worker's own session, not a send-back (docs/notes/2026-12-02-fewer-send-backs-uv.md), so it costs no new session.
- **Verify's rule** stays "the same step after its send-back", stricter than "the same way"; loosening it would be a cap across different failures, which this change leaves out.
- Known flaky tests (rerun alone first) and main's shared failures (held until the fix lands) are handled before this rule.

## Tests

- `test/unit/claims.test.ts`: the same claims failing twice open the gate with the repeated ids and one item, with no send-back; a different second failure goes back to build; after the gate is sent back with words, the same claim failing again is a new streak and a pass moves on. The three-in-a-row tests now fail different claims each round.
- `test/unit/shared-failures.test.ts` ("two strikes on a PR's own red checks"): a second identical head holds with one item naming both heads and no `checks_red`, and polling again adds nothing; a different failure or an extra red check, a green read between, a carry head, and unsigned checks at either head (also one that turned red at the previous head on a later poll) all stay `checks_red`, as does a read with a check still pending at this head (a pending check that settles green makes the next read a strike); a previous head last read with a check pending is compared by its known red checks; a green re-run lifts the hold; the leader's decline lifts it, sends its words, and the next heads are judged afresh; a leader's own hold is left alone. A head red only on a fixed shared failure is not a strike (the existing "after a shared failure's fix lands" tests).
- `test/unit/verify-route.test.ts`: the escalation names the earlier verification.
