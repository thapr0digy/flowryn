# Design findings travel into the build

- Status: done
- Open: not yet run on a real design; a plan's own design (one that planned the phases) carries no claims into its phases (below)

Phase 2 of plan p176; phase 1 was the design panel (docs/notes/2026-11-29-phase-a-design-9b.md). What the design panel found and the designer fixed, and what a reviewer sent back at the design review, now become numbered acceptance claims. The builder's task file carries them. A verifier stage judges them beside the brief's own claims, or the QA stage checks them where no verifier runs. `flowryn timings` reports whether the panel pays off. All of it is plain code: the claims are read from Flowryn's own records, and only the verifier's judging uses a model, as before.

## Design claims

`carriedClaims` (`src/claims/carried.ts`) reads, on every call, in this order:

1. Each ask a reviewer sent back at a design review. A design review is a review gate on a stage whose skill is `flowryn-design`. It counts when it closed as `changes` with words from `gate changes` (a person, the leader relaying one, or the gate validator, which is labelled as such) or from a revival that carried the person's words, and when a person reopened a pass the validator or the evidence gate gave (`gate reopen`; its words are kept in the `gate.reopened` event's `words`). A review closed by a promotion or replaced without words asked nothing. Reviews are taken in the order they were sent back. Words that form a list (`- `, `* `, `• `, `1. `, `1) `; wrapped lines joined) give one ask per item; other words are one ask.
2. Each finding of the task's design panel rounds (`panel_rounds.design` set) that the designer answered `fixed`, oldest round first, in finding order. Findings answered `not-a-problem` or left unanswered do not count, and neither does a review panel's finding (a build's own).

Each claim is one line of at most 300 characters, numbered 1..N: `Design claim 1 (design review g5): the build does what the reviewer asked: <ask>`, or `Design claim 2 (design panel pr3 f1, nothing-hidden): the build does not have this problem: <finding>; the design's fix: <why>`. The number stays the same in the task file, the QA checklist and the verifier's claim text. At most 20 are carried; the rest are counted (the task file and the verifier round's note say how many). A reviewer's asks come first, so the cap cuts panel findings first: what a person still sent back is what the panel missed.

Only the task's own design counts. A plan's design spans its phases, and its findings would ask every phase to prove work it did not do. A phase with a design stage of its own (signal-ui's) carries its own claims.

## Where they go

- **The builder.** Every task file except a verifier's has an `### Acceptance claims from the design (N)` section in its carried context (`contextBlock`'s `claims`). It lists the claims and says who checks them (`claimsCheckedBy`): a verifier stage, if the workflow has one; else a QA stage; else nobody after the build ("prove each one in your tests").
- **The verifier.** `createClaimRound` freezes the brief's claims, then the design's (source `design-panel` or `design-review`), then the review panel's serious findings (source `review-panel`, docs/notes/2026-12-30-risky-change-verifier.md), as `c1..cN`. The steps say how many came from each ("Claims (1 from the brief, 2 from the design, 1 from the review panel): …"). A failed design claim goes back to build as any claim does, and `show` lists it. A brief with no claims of its own still asks the verifier for 1 to 5 of its own (`derived`), beside the carried ones; before, a round with any claim refused `derived`.
- **QA, where no verifier runs** (the built-in `feature-ui`). The QA review's `stage done` refuses (`qa_page_invalid`) while `qa/checklist.md` lacks a numbered item ending `(source: design claim N)` for each carried claim (`missingDesignClaims`), even on a "Nothing visible." card. A QA stage without a review gate is never checked by Flowryn, so there the task file's line is the only prompt.

## The report

`flowryn timings <project>` gains `design_panel` when a design panel round settled in the window (not with `--kind scout`), from `src/panel/report.ts`:

```
design_panel:
  designs: 3 designs read by the panel (4 rounds); 1 lens call did not report
  lenses[4]{lens,read,failed,skipped,rounds_with{any,blocker,major,minor},findings,fixed,not_a_problem,unanswered,cost_usd}:
    claims,3,1,0,2,0,1,1,2,2,0,0,2.1
    code-truth,4,0,0,1,0,1,0,1,1,0,0,3.05
    design-rules,4,0,0,3,0,2,3,5,1,3,1,2.8
    nothing-hidden,4,0,0,2,1,1,1,3,3,0,0,2.6
  gate: 4 design reviews opened after the panel: 1 sent back by a person (2 changes), 0 by the gate validator, 3 passed
```

The columns are the `review_panel` section's too (docs/notes/2026-12-23-review-panels-run-hs.md explains them); `skipped` is always 0 here, since a design panel takes no `when_changed`. A finding two lenses both raised counts for each. The gate line covers the reviews a panel round's answers opened (`panel_rounds.gate_id`). A pass a person reopened with `gate reopen` counts as sent back by a person, not as passed. A lens whose findings are mostly not-a-problem, or that finds nothing, is the one to trim. Changes a person still sends back after the panel are what it missed.

## Choices, and why

- **Read from the records, not stored.** Findings' answers, closed gates and events never change, so the list is a pure function of them. A table of carried claims would be a second copy to keep in step. The verifier's round still freezes them at its start, as it does the brief's.
- **The number in the text.** Brief claims come first in a verifier round, so its `c<N>` ids differ from the design claim numbers. Putting "Design claim N" in the text lets the builder, QA and the verifier name the same claim.
- **QA checked by its checklist, not a claims file.** QA already writes a checklist with a source on each item. Requiring one item per design claim reuses that check. A QA claims file would copy the verifier's contract.
- **The gate validator's send-backs are claims too.** It reviews for the person. The report counts its send-backs apart, since "the person still sent it back" is what measures the panel.
- **In `timings`, not a new verb.** The brief named it, it already has the project scope and window, and the section shows only where there is something to count.
- **No redaction added.** The claims are the lenses' findings and the reviewer's words, both already in Flowryn's records and shown in `show` and the review page. Each is sanitised to one line.

## Tests

- `test/unit/findings-travel.test.ts`: which records become claims and in what order (design review asks first, split by list, then fixed design findings only; validator labelled; a `gate reopen` of a design review counted; QA send-backs, promotions and wordless revivals excluded); the 20 cap, which cuts panel findings before a reviewer's asks; who checks them; the builder's section and its absence from a verifier's task file; the QA checklist rule; the verifier round's ids, sources and steps; `derived` still owed when the brief has no claims; the report over a seeded set, with a reopened pass counted as a person's send-back. `test/integration/gate-validator.test.ts` checks that `gate reopen` keeps its words in the event.
- `test/integration/findings-travel.test.ts`: acceptance through the CLI and a real daemon. A design panel finding is answered fixed after a revised mockup, and the design review passes. The verifier's round holds it as `c2` (source `design-panel`). The verifier fails it, so the builder's task file carries both the claim and the verifier's reason. `show` lists it, and `timings` counts the round, the lens, the fix and the passed review.
- No `CONTRACT_REVISIONS` bump: no harness behaviour changed.
