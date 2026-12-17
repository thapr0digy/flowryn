# Replay past review panels to score a lens text change

- Status: done
- Open: no paid run yet; the first real run will show how closely the control reproduces the stored findings

`scripts/lab/lens-replay.ts` scores a change to a review-panel lens's text on evidence before it ships. It replays the lens's current text (control) and a candidate text on a seeded sample of past change-panel rounds, and counts how many findings each raised again that the builder fixed (hits) or answered not-a-problem (likely false alarms). It's a lab script run by hand: no daemon, scheduler, Herdr or worker is involved, and it opens `flowryn.db` read-only.

## Use

```sh
bun scripts/lab/lens-replay.ts --lens tests --candidate $TMPDIR/tests-v2.md --max-usd 0          # the frozen plan only
bun scripts/lab/lens-replay.ts --lens tests --candidate $TMPDIR/tests-v2.md --max-usd 40 --sample 10 --seed 7 --out $TMPDIR/replay.json
```

- `--lens`: a change-panel lens (security, design-rules, tests, maintainability, or a configured skill lens). Its current text comes from `lensText`, using the newest eligible round's skill.
- `--candidate`: the new text, a file. It gets the same reply contract as the current text, and the same proof rule.
- `--max-usd` (required): `0` is a dry run. A round starts only when both of its calls fit under the remaining cap at their full per-call cap (the round's stored lens `max_usd`, default $2), so ten rounds need a cap of about $40 even though a lens call has averaged about $1. A call that reports no cost counts its full cap.
- `--sample` (default 10), `--seed` (default 1): rounds are sorted by id and shuffled by the seed. The call order inside a round is drawn from the seed as well.
- `--model`: one model for both variants. Without it each round uses what the panel resolved: the lens's model, else the project's `review_model`, else the run's model, else the account's.
- `--out`: the plan, every round's graded findings and the summary as JSON. It's refused inside the Flowryn checkout or a project's repo, because stored code must never be committed, and refused before any call when its folder doesn't exist or can't be written. Write it under `$TMPDIR`.
- `--keep`: keep the scratch folder (the checkouts and each call's contract) and print its path.

## What it does

1. It picks rounds: settled change-panel rounds (not design rounds) where the lens reported, where it raised at least one finding the builder answered, and whose stored diff (`<state_dir>/panels/<round>/diff.patch`) still exists. The plan lists every round left out, by reason. A sampled round whose head can't be unpacked or whose diff can't be read when it comes up is skipped before any call, with its reason.
2. It prints the frozen plan before any call: lens, model, each variant's size and sha256, the sampled rounds with their stored answered counts, the cap, the grading rule, and how many sampled heads the project repos still hold.
3. For each round it unpacks the head with `git archive` into a fresh temp folder, so no worktree or ref is added to the repo. It reads the rules at the base with the panel's own `rulesAtBase` and builds the prompt with `lensPrompt` (brief, approved spec, rules, stored diff). Then it calls each variant through `readOnlyCall` with the contract from `reviewLensContract`, the same pieces `runLens` uses. The variant names never reach the model.
4. It grades deterministically (`matchFindings`). A new finding matches a stored finding of the lens in the same round when the file is the same and the lines are within `LINE_WINDOW` (3), or either has no line. Matching is one to one, nearest line first, and ignores wording, since a text change is meant to reword. A round is scored only when both variants replied readably.
5. It prints one line per round, then a table per variant: rounds, raised, hits, false alarms, unanswered, new, hits as a share of the stored fixed findings, hits as a share of hits plus false alarms, failed calls, and cost.

## Reading the score

- Compare the candidate with the control from the same run, never with the stored counts. Stored findings were raised by whatever text was current then, and the model varies from run to run. The control run is the baseline for both.
- Label noise. A builder may answer not-a-problem to avoid work, or answer fixed to a finding that wasn't real. Of the 1,475 answered change-panel findings stored on 2026-12-17, 95% are fixed, so false alarms are rare and noisy: read them by hand before trusting a drop.
- "New" findings may be real problems the panel missed, noise, or a re-raise of something the checker disproved (disproved findings are not stored). Read them.
- The stored line is the merged finding's line (its most severe member's), so a lens that re-raises its own finding more than 3 lines away shows as new.
- One run per variant per round: with ten rounds, a difference of one or two hits is within noise. Use a bigger sample for a close call.

## Tests

`test/unit/lens-replay.test.ts` covers arguments (no cap refuses), the `--out` refusals (inside a repo, a missing folder), round eligibility and its skip reasons on an in-memory database, seeded sampling, the matcher (window edge, across files, null lines, one to one, nearest first), the tally, and `replay` with an injected call. Those `replay` tests check that both variants run on the same prompt blind, that a round stops before it would pass the cap, that a zero cap makes no call, that a failed or unreadable variant leaves the round unscored, and that an unpreparable round is skipped before any spend. No test reaches a model or git.

## Later

`--repeats k` to average model noise per round, a blinded model judge for unmatched findings, Pi runs, and design-panel lenses.
