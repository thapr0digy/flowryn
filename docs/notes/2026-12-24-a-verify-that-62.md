# A verify that fails only because main moved steers its worker by itself

- Status: done
- Open: not yet run live on appsec-signal; a leader's own `flowryn verify` and a landing-queue project's auto-verify failing behind main are unchanged (note 3i's follow-ups)

appsec-signal's corrections scout (corrections-become-check-qg) found the leader hand-steering workers whose auto-merge verify failed at the project's base check ("make secrets-changed: HEAD lacks 6 commits of origin/main: git merge origin/main (never rebase), then rerun") because other PRs landed after delivery (m2946, m3079, m3198). The auto-merger already merges main itself in that case (docs/notes/2026-12-10-an-auto-merge-3i.md), but skips the merge while the worker is busy, and a worker that has just delivered usually still is: until this change, 64 `verify.sent_back` and 10 `verify.escalated` events carried `base_merge: "the worker is busy"`. Those fell to the generic send-back ("Fix it" plus the gate's tail), and the second one at a new head was escalated as a repeat ("failed again after its fix: what assumption did both fixes share?") and held for the leader (a-withdrawn-consent-54: v3433, then v3438 held, then the leader's m3198). Plain code; no model.

## The rule

Only on the auto-merger's `verifying` step (`fromVerifying`, src/verify/auto-merge.ts): when a PR's verify failed only at the base check (`behindBaseOnly`, the 3i contract) and `mergeBaseIfBehind` skipped its own merge (worker busy, dirty worktree, fetch or push refused, the `MAX_BASE_MERGES` cap), the failure is **behind-base**. The auto-merger passes the base to `routeVerifyOutcome` (src/verify/route.ts), which then answers:

- Fewer than `MAX_BEHIND_BASE_STEERS` (3) behind-base send-backs in a row for the run: a send-back with fixed text (`behindBaseText`): nothing in your change failed; merge the base in (`mergeClause`, docs/notes/2026-12-28-say-merge-main-5s.md), rerun the tests your change touches, commit any fix, push, deliver again. No step output is echoed. It goes through the same `sendBack` as any verify send-back (the stage restarts through the scheduler's grant; a gone worker is resumed or relaunched by `workerReturnLaunch`).
- Its `verify.sent_back` event carries `behind_base: <base>`, and the auto-merge row moves to `sent_back` with reason `behind_base`. `verifySendBacks` and `legacySentBackAt` leave both out, so a behind-base send-back is no fix attempt: it never makes a later failure a repeat, a "second failure at the same head", or count toward `MAX_VERIFY_SEND_BACKS`.
- The fourth in a row is the leader's: `verify_failed`, held, with "verify vN found <head> behind origin/<base> again after 3 merge-main send-backs in a row: <base> moves faster than this task's verify, or the gate's base check is wrong". No premise question. That escalation carries no `behind_base`, so it ends the streak: after the leader's item, the next behind-base failure is steered again.
- The streak counts the run's `behind_base` send-backs since its last other verify send-back or escalation and since the last passed verify of the same PR (`pr.verified` with its URL). A passed light check (`local:<branch>`) or merge check runs under its own ref and does not end it: a worker's `deliver` passes the light check before every redelivery. A new run of the task starts at zero.
- When the auto-merger's catch-up found the head already holds origin/<base> (`the head already holds origin/main`), git contradicts the gate's line: no base is passed and the failure routes as any other.

Every other caller of the router passes no base and routes exactly as before: a leader's own `flowryn verify` (`routeManualVerifies`), the merge check, the landing queue's car, the landing batch's light check, and a landing-queue project's auto-verify (the daemon tries no merge there).

## Choices

- The caller opts in by naming the base, and the router keeps the counting: "is this a fix attempt" is decided in one place, and a caller that tried no merge cannot take the route by accident.
- A streak, not a per-run total: the brief asks for consecutive failures, and a long run would spend a total on unrelated episodes.
- 3, as `MAX_BASE_MERGES` and the merge check's retries: with about a 14% chance main moves during one re-verify on appsec-signal (3i's measure), three misses in a row are about 0.3%.
- A payload mark on `verify.sent_back`, not a new event kind: every reader of send-backs (judged-elsewhere, timings, `run.sent_back`) keeps working.
- No config key, no migration, no PROTO change.
- Waiting for an idle worker so the daemon can merge was out of this brief's scope. Since 2026-12-29 it does, for 10 minutes (docs/notes/2026-12-10-an-auto-merge-3i.md, "A worker still in its turn"), so these steers are for a worker busy past that and for the other skips.

## Tests

`test/unit/verify-route.test.ts` "a verify that failed only because main moved": the steer with `behind_base` and no item; the text (merge, never rebase; no output echoed); twice at new heads, never held (a-withdrawn-consent-54); a real failure after a steer is a first send-back even at the same head, and a behind-base failure after a real send-back of the same step is a steer; steers do not use up `MAX_VERIFY_SEND_BACKS`; the fourth in a row goes to the leader with the plain reason and resets; a passed verify between steers ends the streak, a passed light check before each redelivery does not; another run's steers do not count; a line naming another branch is real work; a leader's own verify and a landing-queue project's auto-verify keep today's route; a behind-base gate step with `rerun_failed` earns no flake rerun.

`test/unit/merge-check.test.ts`: after the merge cap and with a dirty worktree the worker is now steered (`behind_base`); a head that already holds main still takes today's route.
