# A task past its spend cap starts no new send-back round

- Status: done
- Open: cap state is not yet shown in `flowryn cost` or `flowryn show` (the hold and its item are); no per-project cap
- Config: `[upkeep] task_cost_cap_usd`

The user, 2026-12-31: "the cap should probably be $30 per task". Asked how a task should stop, they chose "No new
rounds": at the cap the task finishes the stage it is in but starts no new send-back round; then it ships what passes,
or the leader splits the rest into a small follow-up. Nothing is lost mid-stage.

## The setting

```toml
[upkeep]
task_cost_cap_usd = 30   # dollars at API list prices, all of a task's runs; 0 (the default) turns it off
```

It is measured exactly as `task_cost_alert_usd` is (src/cost/watch.ts, docs/notes/2026-12-02-flowryn-cost-53.md), and
the alert keeps working beside it. The cost pass now runs on every upkeep pass (`[upkeep] interval_ms`, 10 minutes by
default) instead of hourly, so a task past the cap is known within one interval: one round can slip through in that
time. The day and week receipts still record once (they skip once their date is recorded); the task step reads only
the transcript lines added since the last pass.

## What happens at the cap

1. The cost pass appends `cost.task_capped {usd, cap}` when a task's total reaches the cap, and again on a later pass
   when a live or recent task's total grew, so a hold names the current cost. Nothing else changes: a run moving forward keeps going to ship, and the stage running is never cut off.
2. A later send-back that would start a new fix round is recorded as always (the stage is requested with its note, the
   merge gate closed, approvals voided) and the run is held: `run.held` with `by: cost-cap`, `cost.cap_held {why, usd,
   cap, stage}`, and one `cost_capped` item (P1, an action item, so it wakes the leader) naming the task, its cost, the
   cap, what failed and the ways on. The scheduler grants a held run nothing. A worker still in its slot is told to
   stop; one already gone gets nothing until the release. Once that worker is idle its slot is freed, and with a launch
   pending it is parked (docs/notes/2026-12-28-a-run-waiting-3s.md). A leader's `decline` or `gate changes` that is held
   replies that the run is held at its cost cap, with the release command. Red checks held this way open no
   `checks_sent_back` line: the `cost_capped` item says what failed. A daemon hold on the delivery (a shared
   failure of main, or two strikes) gives way to the cap hold, since the send-back ends what it waited for; a leader's
   own hold stays as it is.
3. The leader decides:
   - Ship what passes, or split the rest into a follow-up task: `flowryn release <task> --body-file -` with that
     instruction (drop what failed and deliver; the rest is task X). The instruction is also added
     at the end of a stage note still to be delivered (a pending launch's, or a waiting stage's), so it comes after the
     failure; a pending launch keeps its kind. The held round goes on with it; a later counted
     send-back holds again with a new item (one item per hold).
   - Lift the cap for this task for good: `flowryn release <task> --lift-cap "<reason>" --body-file -` appends
     `cost.cap_lifted {by, reason, usd, cap}` and releases. Refused on a hold that is not the cap's, or with a blank
     reason.
   - Or `flowryn cancel <task>`.

The cap state is read from events only, so no send-back needs the config: the task's newest of `cost.task_capped` and
`cost.task_uncapped` decides, and any `cost.cap_lifted` ends it. When the cap changes, the next pass measures each
capped task again: at or over the new cap it gets a new `cost.task_capped`, under it (or cap 0) a
`cost.task_uncapped`. A lifted task is never marked again. A cost pass that fails or a transcript it cannot read never
holds work: a task never measured is never held (the gaps show in `flowryn cost`).

A held run's task stays In flight, as with any hold, so the reconciler raises no divergence.

## Which send-backs count

Counted (a new fix round Flowryn or the leader would start):

- every verify failure after delivery: manual verify, auto-merge and its merge check, light check, landing batch, merge
  queue (src/lifecycle/send-back.ts `sendBack`);
- red checks, the away-merge validator's changes, a leader's `flowryn decline`;
- a review gate's changes by the leader or the gate validator (src/lifecycle/stages.ts `sendBack`);
- failed claims at a verifier stage (`finishVerifier`);
- a review panel's major finding back to build (src/panel/route.ts).

Not counted (`round: false`): sends that only take main in (conflict nudge, merge main, stacked base landed, shared
failure fixed, policy follow, an auto-merge verify that failed only behind its base, a landing batch's migration-number clash, a batch drop with no failed verify) and a
person's own words (PR review feedback, a human's decline or review-gate changes, the user reopening a review). A new
send-back path counts unless it says otherwise.
Also not counted: a revived review (`reviveReview`, changes on a review whose run ended for good), since it is the leader's own deliberate start.

## Why not a hard stop

The user chose against stopping a stage at the cap: it throws away the work in progress and leaves half-done trees.
This week's costliest tasks (one-event-is-gu $114, service-accounts-api-ds $134, every-page-s-ai $85) got there by
piling up review, QA and verify send-back rounds, so the cap bites at the send-back, not at forward progress.

Other ways rejected: refusing the send-back with an error (most send-backs are the daemon's, with nobody to read it,
and its words would be lost); measuring cost at each send-back (transcript reads are async, the send-backs run in
synchronous transactions at about 25 call sites); a new `flowryn cost lift` verb (release already lets a held run on).

## Tests

- test/unit/claims.test.ts "the cost cap": failed claims past the cap hold at build with one item naming cost, cap and
  round; under the cap (or uncapped) they go back as today; a pass past the cap advances; the leader's gate changes
  count, the user's do not; a delivered send-back counts unless `round: false`; release lets the round go on and the
  next one holds again; a lift ends the cap; a run already held is not held twice.
- test/unit/panel.test.ts: a major finding past the cap holds; after release, a minor-only round goes on to ship.
- test/unit/cost.test.ts: the pass marks a task once beside the alert; a raised cap or 0 uncaps; a lifted task stays
  unmarked.
- test/unit/hold.test.ts: `release --lift-cap` on a cap hold lifts and releases; on a leader's hold it is refused.
- test/unit/freed-worker-slot.test.ts: a release reaches the relaunch of a retired worker; a capped run with a launch
  pending frees its slot, is parked and keeps that launch through the release.
- test/unit/shared-failures.test.ts: declining a two-strikes hold past the cap is held at the cap; a send-back during a
  shared-failure hold past the cap is held at the cap and stays so when the fix lands; one during a two-strikes hold is
  held at the cap with one item; red checks past the
  cap open the `cost_capped` item alone.
- test/unit/verify-route.test.ts: a behind-main send-back is not held; held decline and gate-changes replies.
- test/unit/upkeep.test.ts: the cost pass runs on every upkeep pass.
