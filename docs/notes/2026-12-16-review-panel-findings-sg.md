# Review panel findings must prove a reachable failure

- Status: done
- Open: not yet run on a live panel (how well live lenses fill the fields, and how often the checker disproves, are unmeasured); a checker verdict that lowers severity is a follow-up

AI review raised races that cannot happen, or do not matter, as blockers, and conceded only after a person pushed back. The review panel (docs/notes/2026-11-28-phase-fan-out-p9.md) now asks the lenses whose findings claim a defect in behaviour to prove each one, drops a serious finding that does not in plain code, and has a separate checker try to disprove the rest before the builder sees them. Nothing is written into the reviewed project.

## Proof lenses

Each built-in review lens in `src/skills/lenses.ts` says whether it `proves` its findings: `security`, `tests` and `blast-radius` (docs/notes/2026-12-17-a-blast-radius-hp.md) do; `maintainability` and `design-rules` judge structure and keep the plain reply shape. A lens with its own skill text, and every design-panel lens, never proves. `lensText` returns the flag with the text, so the prompt that asks for the fields and the parse that requires them read one value.

A proof lens's reply rule (`PROOF_LENS_REPLY`, in `lensContract(true)`) adds three fields to each finding:

- `trigger`: the exact sequence of events that makes it fail, `file:line` per step;
- `reachable`: each guard checked (a lock, a transaction, a single consumer, call order, validation, a caller's check) and why it does not stop the trigger;
- `consequence`: what concretely breaks, and who notices.

For a missing test, the tests lens fills them with the untested code path, the tests searched, and what can break unnoticed.

The same rule carries `CONSEQUENCE_SEVERITY`, the one copy of the severity rule: blocker only for data loss or corruption, a security hole, an outage, or a wrong result a user sees; major for a real bug with limited impact; logging, ordering, style and wording minor at most. It applies only to the proof lenses: `maintainability`, `design-rules` and skill lenses keep their own severity wording.

## The drop

`parseLensReply(lens, text, proves)` drops a proof lens's blocker or major finding with any of the three fields missing or empty, and counts it in the malformed-findings note under its own reason (`… a blocker or major with no trigger/reachability/consequence`). A minor finding without them is kept, so a hunch can still be raised. Each field is sanitized and cut at 800 characters.

Merging carries a cluster's proof only when every member has one: a cluster that mixes a structural finding with a behaviour finding is never sent to the checker, so a disproof cannot hide the structural one.

## The checker

After the reviewers and the lead (if any) end, the drain takes the round's findings so far (`roundFindingsSoFar`: the merge with the lead's groups) and picks the checkable ones: blocker or major with proof. None: the round settles as before, with no checker call. Some: one checker row is queued (`panel.checker_queued`) and starts through the same grant as a lens: worker lease, usage and harness gates, host check, held runs, restart recovery, cancel, one retry for an unreadable reply, the lens cap and deadline (`checkerDef()`), and the project's review model. Its spend counts in panel spend.

This is the only new model step: judging whether a trigger is reachable means following code paths and guards across files, which no rule can do.

The checker's prompt (`checkerPrompt`) holds only each finding's id, file, line, claim, trigger and consequence, fenced as data, and names the checkout it may read. It never sees the lens's evidence or reachability text, the brief or the diff. It answers `{"verdicts": [{id, verdict: disproved|holds|unsure, cite, why}]}`.

Plain code reads the answer (`parseCheckerReply`, `citeExists`):

- a disproof counts only with a `file:line` cite whose file exists under the checkout by real path and whose line is within it; otherwise the finding stands as `unsure`, with a note;
- a finding with no verdict stands as `unsure`; unknown or repeated ids are ignored;
- an unreadable reply, twice, fails the checker: every finding routes, the notes say `the checker did not report (…); nothing was dropped`, and the usual panel_failed item opens.

At settle, `applyVerdicts` drops the disproved findings (matched by id, place and words, so a stale verdict drops nothing) and renumbers the rest. `holds` and `unsure` findings route as before, with the verdict in the findings file.

## Where it shows

- The findings file: each proof finding's trigger, reachability, consequence and checker verdict, and a `## Dropped by the checker (N)` section listing each dropped finding with the line the checker cited and why.
- `flowryn show <task>`: each lens line counts its disproved findings (`tests: done, 3 found, 1 disproved, $0.25`), the checker has its own line (`checker: done, 2 checked, 1 disproved, $0.12`, or `checker: failed (…), nothing dropped`), and the round lists `dropped_by_checker`.
- `panel.settled` carries `checked` and `disproved`.
- The worker's `stage show` lists only what reached it.

## Pushback

The answer instructions (the stage steps, the findings file's header, the send-back note, the answers file's errors) now say a not-a-problem answer cites the `file:line` that shows it. This is an instruction, not a check, so an answer such as "same as f2" is still accepted. The design panel's wording is unchanged.

## Data

Migration 85 (`panel-checker`) replaces `panel_lenses.is_lead` with `role` (`reviewer`, `lead`, `checker`), backfilling the lead. Every reviewer filter reads `role = reviewer` (`reviewers()` in `src/panel/store.ts`). The checker row's `findings` column stores the findings it tried with their verdicts. A configured lens may not be named `checker`.

## Not done

- A checker verdict that lowers severity when the consequence is trivial: today only the lens's prompt rule guards severity.
- A `proves` key for custom skill lenses.
- Reproducing a finding by running code in the panel itself: its lenses and checker only read. A later verifier stage tries to reproduce the serious `security` and `blast-radius` findings (docs/notes/2026-12-30-risky-change-verifier.md).
- Checking in code that a not-a-problem answer cites a line.
