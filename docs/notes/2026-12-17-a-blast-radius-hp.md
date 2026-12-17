# A blast-radius review lens

- Status: done
- Open: not yet run on a live panel; how often it finds real out-of-diff breakage, and how noisy it is, is left to the lens-replay evaluation

The review panel (docs/notes/2026-11-28-phase-fan-out-p9.md) reads a change in context, but no lens was told to hunt what sits outside the diff and depends on it. `blast-radius` is a fifth built-in review lens, in `src/skills/lenses.ts`, and the `review-panel` preset (`REVIEW_PANEL_LENSES`) now runs it after the other four. The idea comes from pstack's blast-radius skill; the text is Flowryn's own.

## What it asks

1. Find the one fact the change is safe because of (nothing else reads this field; every caller passes the new argument; old rows are migrated) and prove it as far as it can: cited (a line says so) or walked (every dependent found was followed).
2. For each thing the diff changes, search the whole checkout for what else reads, writes or depends on it, and walk each one. Hardest look: wire formats and the protocol versions a peer checks; stored data (schema, migration numbering and order, rows written before the change); other readers and writers of the same table, file, event, environment variable or config key; version or revision numbers a contract, cache or consumer keys on; config and defaults other code reads; teardown and timing.
3. Keep a cleared list while working. Neither the safety fact nor the cleared dependents are findings: only a dependent the change breaks is.

A finding's `file` and `line` are the broken dependent outside the diff, not the changed line, so the checker reads the far-off code. `trigger` runs from the changed line to it; `reachable` names the safety fact, how far it was proved and why it does not cover this dependent; `consequence` says what breaks and who notices.

## A proof lens

It is `proves: true`, so it gets `PROOF_LENS_REPLY` and everything docs/notes/2026-12-16-review-panel-findings-sg.md describes: a blocker or major without trigger, reachable and consequence is dropped, and the checker tries to disprove the rest. No reply, parser, merge or storage change.

## Choices

- No "ran" proof: a panel lens has Read, Grep and Glob only (`CLAUDE_REVIEW_TOOLS`), and the checkout is the change author's untrusted code. The text says the lens cannot run anything rather than ask for a step it cannot take.
- The safety fact rides in each finding's `reachable`; the cleared list is a working list, not output. A reply field for either waits for the evaluation to show reviewers want it.
- Appended last to the preset, so the other lenses' order and merge order are unchanged.
- Cost: one more lens call per round, at the lens defaults ($2 cap, 10 minutes), shown on its own `flowryn show` line like the others. Runs already dispatched keep the four-lens fan-out they were frozen with. A project that lists its own lenses can add `{ lens = "blast-radius" }` with no skill.
- No `PROTO`, migration or `CONTRACT_REVISIONS` change: lens rows store any name.

## Tests

`test/unit/panel.test.ts`: the preset holds `blast-radius` and every preset lens has built-in text; a configured list names it with no skill and it resolves as a proof lens; the proof-lens loop includes it. The runner tests use a fixed four-lens fixture panel, so a preset change does not move their counts.

`scripts/lab/panel-live.ts` (the live check, not run yet for this lens) plants one breakage for it: the change renames `email` to `mail` in `src/export.ts`, and `src/import.ts`, outside the diff, still reads `row.email`.
