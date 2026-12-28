# A repeat failure questions its premise

- Status: done
- Open: not yet run on a live repeat failure

When a fix fails the same gate a second time, the next try is often the same idea with the same hidden assumption. Now the leader's item asks "what assumption did both fixes share?", and the next send-back asks the worker to state the premise its last fix rested on, test it with a run, and only then fix. The worker's next handoff must carry that, or the call is refused. The idea is pstack's `principle-attack-the-premise`.

Plain code throughout (`src/lifecycle/premise.ts`): the existing repeat rules decide when, a section parser checks the answer, and no model judges either.

## When it fires

The repeat detections already existed; their thresholds are unchanged.

| Repeat | Where | The leader's line | The worker's brief |
|---|---|---|---|
| A verify step fails again after its send-back (any head) | `routeVerifyOutcome`, src/verify/route.ts | The escalation's reason opens with "`<step>` failed again after its fix: what assumption did both fixes share?", so every item built from it (auto-merge `auto_merge_held`, a leader verify's `verify_failed`, a landing leave) shows it before its 120-character cut. `verify.escalated` gets `repeat: true`. | The leader's `flowryn decline` adds the premise section |
| The same red PR checks at two heads (two strikes) | `holdTwice`, src/reconcile/two-strikes.ts | `failed_twice`: "PR checks failed the same way twice (at …, then …; what assumption did both fixes share?)". "held, not sent back again:" became "held:" so the decline command still fits the 200-character line. | The leader's `flowryn decline` (which lifts the hold) adds the section |
| A second review-panel round in a row with a major finding | `routeSendBack`, src/panel/route.ts | - | The send-back note to build adds the section |
| The panel's round cap (major findings `FAILED_ROUNDS_LIMIT` rounds in a row) | same | The round note: "…: answer each finding; the review panel failed again after its fix: what assumption did both fixes share?" | (the builder answers each finding, as before) |

A first failure is unchanged: a first verify send-back, a decline with no repeat behind it, the panel's first send-back, and its no-new-commit cap (a disputed finding is no failed fix).

A decline counts as a repeat when the run is held by two strikes, or when a repeat `verify.escalated` came after the run's last `run.delivered`. A green read that lifted a two-strikes hold ended that repeat.

## The section and its check

The brief's section:

```
This is a repeat: `bun test` failed again after a fix. Before another fix, find the assumption your last fix rested on and test it with a run.
Then deliver again with a handoff (--handoff-file; $FLOWRYN_BIN template handoff prints its shape) that adds a ## Premise section of four lines:
Premise: the assumption your last fix rested on
Test: the command you ran to test it
Result: what it showed
Fix: the fix that follows
Without it the call is refused.
```

Asking appends `premise.asked` (`what`, `cause`: `decline` or `panel`) in the send-back's transaction. While the run's newest `premise.asked`/`premise.stated` is an ask, the premise is owed: `deliver`, `stage begin` and `stage done` refuse a call with no handoff (even where none is otherwise owed: a build stage with no build skill, a redelivery from the last stage), and `checkHandoff` adds the premise problems to the handoff's own. The section is found by the handoff parser (a heading inside a fenced block is text); each of `Premise:`, `Test:`, `Result:`, `Fix:` must start a line with text that is not a template slot, `none` or `todo`. A refusal is `handoff_invalid`, naming every problem, with the hint naming the repeat. A bug-fix build owes its `## Repro` section too: one refusal names the problems of both (docs/notes/2026-12-28-reproduce-first-fix.md).

When the call commits, `premise.stated` (`what`, `premise`: the section, at most 1,024 characters) answers the ask. It is the record for a last-stage redelivery, whose handoff is checked but not kept.

## Choices

- **The handoff check, not the report check.** `reportProblems` (docs/notes/2026-11-22-phase-reports-the-3k.md) reads a scout's `deliver --report` file. A ship delivery and a panel return carry a handoff, so `checkHandoff` is the place; the pattern is the same plain parser with every problem named.
- **The decline carries the section, not the escalation.** The verify router never sends a repeat back: it escalates. The leader's `decline` is how the work goes back, so the section rides on it, whatever words the leader adds.
- **Four labelled lines.** The only shape plain code can check for "tested with a run". Whether the premise is a good one is the leader's to read.
- **Events, not a column.** `premise.asked`/`premise.stated` need no migration and are the audit trail.
- **The leader skill is untouched.** It sits at 5,990 of its 6,000 characters; the item lines and `decline` carry the question.

## Not covered

- The light check before `deliver` (src/verify/pre-deliver.ts) refuses per head and counts no send-back, so it asks for no premise.
- A leader's `flowryn steer` to a still-running worker after its own verify escalated carries only the leader's words.

## Tests

- `test/unit/verify-route.test.ts`: a first failure's send-back has no premise; the same step failing at the next head escalates with the question first in the item and `repeat: true`, and the leader's decline asks for the premise.
- `test/unit/shared-failures.test.ts`: the `failed_twice` line asks the question; a decline of the two-strikes hold adds the section and one `premise.asked`; after a green read lifted the hold, a decline asks for none.
- `test/unit/panel.test.ts`: round 1 sends back without the section, round 2 with it, and the cap's note ends with the question.
- `test/unit/stage-begin-handoff.test.ts`: refused without the section (naming it) or with a slot left; a build that owes no handoff of its own owes one once asked; a fenced section does not count; a passing one records `premise.stated` and clears the debt; a last-stage redelivery owes it and records it only when the call commits.
