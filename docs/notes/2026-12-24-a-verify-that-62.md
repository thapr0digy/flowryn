# A verify that fails only because main moved steers its worker by itself

- Status: done
- Open: not yet run live on appsec-signal; a landing-queue project's behind-main auto-verify is unchanged (note 3i's second follow-up)

appsec-signal's corrections scout (corrections-become-check-qg) found the leader hand-steering workers whose auto-merge verify failed at the project's base check ("make secrets-changed: HEAD lacks 6 commits of origin/main: git merge origin/main (never rebase), then rerun") because other PRs landed after delivery (m2946, m3079, m3198). The auto-merger already merges main itself in that case (docs/notes/2026-12-10-an-auto-merge-3i.md), but skips the merge while the worker is busy, and a worker that has just delivered usually still is: until this change, 64 `verify.sent_back` and 10 `verify.escalated` events carried `base_merge: "the worker is busy"`. Those fell to the generic send-back ("Fix it" plus the gate's tail), and the second one at a new head was escalated as a repeat ("failed again after its fix: what assumption did both fixes share?") and held for the leader (a-withdrawn-consent-54: v3433, then v3438 held, then the leader's m3198). Plain code; no model.

## The rule

In the router every failed verify goes through (`routeVerifyOutcome`, src/verify/route.ts), after the verdict says "send back" and the run is live: when every failed step printed the base check's line naming the run's base (`behindBaseOnly`, the 3i contract), the failure is **behind-base**.

- Fewer than `MAX_BEHIND_BASE_STEERS` (3) behind-base send-backs in a row for the task: a send-back with fixed text (`behindBaseText`): nothing in your change failed; `git fetch origin`, `git merge origin/<base>` (never rebase, amend or force-push), rerun the tests your change touches, commit any fix, push, deliver again. No step output is echoed. It goes through the same `sendBack` as any verify send-back (the stage restarts through the scheduler's grant; a gone worker is resumed or relaunched by `workerReturnLaunch`).
- Its `verify.sent_back` event carries `behind_base: <base>`, and the auto-merge row moves to `sent_back` with reason `behind_base`. `verifySendBacks` and `legacySentBackAt` leave both out, so a behind-base send-back is no fix attempt: it never makes a later failure a repeat, a "second failure at the same head", or count toward `MAX_VERIFY_SEND_BACKS`.
- The fourth in a row is the leader's: `verify_failed`, held, with "verify vN found <head> behind origin/<base> again after 3 merge-main send-backs in a row: <base> moves faster than this task's verify, or the gate's base check is wrong". No premise question. That escalation carries no `behind_base`, so it ends the streak: after the leader's item, the next behind-base failure is steered again.
- `behindBaseStreak(db, task)` counts the leading `behind_base` events among the task's `verify.sent_back` and `verify.escalated`, newest first.
- When the auto-merger's catch-up found the head already holds origin/<base> (`the head already holds origin/main`), git contradicts the gate's line: the failure routes as any other (`routeVerifyOutcome(..., headHoldsBase)`).

Every caller acting on a routed send-back builds its text and payload with `sendBackOf(v, route, label, path, extra)`, so the steer and the event mark cannot disagree with the route: the auto-merger (`fromVerifying`, `fromMergeChecking`), a leader's own `flowryn verify` (`routeManualVerifies`, closing 3i's first follow-up), the landing queue's car and the landing batch's light check. Verifies of a merge with main (merge check, merge queue) never print the line in practice.

## Choices

- One rule in the router, not a branch in the auto-merger: "is this a fix attempt" is decided in one place for every path.
- A streak, not a per-run total: the brief asks for consecutive failures, and a long run would spend a total on unrelated episodes.
- 3, as `MAX_BASE_MERGES` and the merge check's retries: with about a 14% chance main moves during one re-verify on appsec-signal (3i's measure), three misses in a row are about 0.3%.
- A payload mark on `verify.sent_back`, not a new event kind: every reader of send-backs (judged-elsewhere, timings, `run.sent_back`) keeps working.
- No config key, no migration, no PROTO change.
- Rejected: waiting for an idle worker so the daemon can merge (a new waiting state and timer; the brief put new daemon merging out of scope).

## Tests

`test/unit/verify-route.test.ts` "a verify that failed only because main moved": the steer with `behind_base` and no item; the text (merge, never rebase; no output echoed); twice at new heads, never held (a-withdrawn-consent-54); a real failure after a steer is a first send-back even at the same head, and a behind-base failure after a real send-back of the same step is a steer; steers do not use up `MAX_VERIFY_SEND_BACKS`; the fourth in a row goes to the leader with the plain reason and resets; a line naming another branch is real work; a leader's own verify gets the same steer; a behind-base gate step with `rerun_failed` earns no flake rerun.

`test/unit/merge-check.test.ts`: after the merge cap and with a dirty worktree the worker is now steered (`behind_base`); a head that already holds main still takes today's route.
