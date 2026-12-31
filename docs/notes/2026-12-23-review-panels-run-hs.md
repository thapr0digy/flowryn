# Review panels run only the lenses that can find something in the change

- Status: done
- Open: the `[workflows.signal-ui]` design-rules rule (below) goes into `~/.flowryn/config.toml` only once a daemon with this change runs (an older one refuses the key); the true "after" hit rate needs 30 days of `flowryn timings` data
- Config: `[workflows.<id>] stages = [{ ..., fanout = [{ lens, ..., when_changed = ["<glob>", ...] }] }]`

A review lens can carry `when_changed` globs, the same key, grammar and validation as a verify step's (docs/notes/2026-11-06-fast-tests-parallel-36.md). Before the round's first lens, the panel reads the files the change touched since the merge base its diff starts from, once, and each conditioned lens whose globs match none of them is recorded `skipped` with why. No model decides: the verify steps' own gate (`changeGate`, `src/verify/changed.ts`) does.

## Using it

```toml
[workflows.signal-ui]
stages = [
  # ...
  { id = "review", fresh = true, review = true, effort = "high", fanout = [
    { lens = "security", model = "claude-opus-5-5" },
    { lens = "design-rules", model = "claude-sonnet-5-5", when_changed = ["ui/**", "DESIGN.md"] },
    { lens = "tests", model = "claude-sonnet-5-5" },
    { lens = "maintainability", model = "claude-sonnet-5-5" },
    { lens = "blast-radius", model = "claude-sonnet-5-5" },
  ] },
  # ...
]
```

- Absent: the lens always runs. Presets (`review-panel`, `design-panel`) and every frozen run's panel keep today's behaviour.
- Refused at load (`config_invalid`): an empty or non-list value, a malformed glob (named, with why), `when_changed` on the security lens (lens `security` or skill `lens-security`: security reads every change; a project's `risky_paths` decide only whether a verifier runs, docs/notes/2026-12-30-risky-change-verifier.md), on a lead (it joins findings, not files) and on a design panel (it reads a design, not a change).

## What a skip looks like

- `flowryn show <task>`: `design-rules: skipped: none of the 2 files changed against main matches its when_changed (ui/**, DESIGN.md)`.
- The fleet line while it reads: `2 of 4 lenses ended; running tests 40s, maintainability 40s; skipped design-rules` (a skip counts apart).
- The builder's steer: `The review panel (security, tests, maintainability) found nothing. Not run, as the change has nothing for them: design-rules (...)`; the findings file's Notes list it.
- Events: `panel.round_prepared` and `panel.settled` carry `skipped`. A skip is not a lens that did not report: no `panel_failed` item.
- Every reviewer skipped (only possible without a security lens): the lead is skipped too, and the round settles with no call. The steer, or a send-back panel's note, says the panel did not read the change, never that it found nothing; so it does when every lens failed.
- The changed files cannot be read: every lens runs; `panel.round_prepared` carries `changed_files_unknown` and the daemon log says why.
- Stored as `panel_lenses.state = 'skipped'` (migration 87 widens the CHECK), reason in `reason` and `notes`.

## Measuring it

`flowryn timings <project> --since 30d` has a `review_panel` section beside `design_panel` (one tally, `src/panel/report.ts`): per reviewer lens, rounds `read`, `failed`, `skipped`, `rounds_with` a finding (`any`, `blocker`, `major`, `minor`, from the lens's own reply), merged findings and how they were answered, and `cost_usd`. A round settled before any lens was asked (a small change, an empty or unreadable diff) is not counted.

The 30 days before this change, signal-ui (299 settled change rounds, each with its stored diff):

| lens | rounds | with a finding | blocker | major | minor | fixed / not a problem | cost |
|---|---|---|---|---|---|---|---|
| security | 299 | 58 (19%) | 4 | 35 | 33 | 75 / 14 | $323.63 |
| design-rules | 299 | 189 (63%) | 0 | 104 | 166 | 420 / 35 | $299.45 |
| tests | 299 | 236 (79%) | 4 | 107 | 227 | 646 / 25 | $318.92 |
| maintainability | 299 | 267 (89%) | 2 | 192 | 237 | 818 / 51 | $331.37 |
| blast-radius | 86 | 49 (57%) | 2 | 29 | 26 | 58 / 8 | $101.51 |

By file class: design-rules found nothing on the 40 rounds with no `ui/**` file ($23); that is the one rule the data backs. tests raised findings on 9 of 22 rounds with no non-test code (15 fixed, on test files, scripts and the Makefile), so "tests only when non-test code changed" would lose real findings; it found nothing on the 8 docs-only rounds, too few to need a rule. security found something on 6 of 40 no-ui rounds and stays on. maintainability found something on 28 of 40 no-ui rounds. Replaying the design-rules rule over the same diffs: it runs on 259 of 299 rounds, loses 0 findings, saves about $23 a month (1.7% of the panel's spend).

## Tests

`test/unit/panel.test.ts`: the key and its refusals; a change with no ui files skips design-rules (row, show, fleet line, findings file, steer, events, no item); a ui change runs it; a panel without the key never reads the changed files; unreadable changed files run every lens; every reviewer skipped settles with no call. `test/unit/findings-travel.test.ts`: the `review_panel` tally.
