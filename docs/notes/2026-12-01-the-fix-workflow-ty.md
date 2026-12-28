# The fix workflow gets a maintainability review

- Status: done
- Open: not yet run on a real fix run with a real model; the lens's text was not re-tuned on a live panel
- Config: `[workflows.<id>] stages = [{ ..., send_back = true }]`

Most work runs on the built-in `fix` workflow, which went from build straight to ship with no review. It now has a third stage between them, `review`: a review panel (docs/notes/2026-11-28-phase-fan-out-p9.md) with one lens, `maintainability`, on a stage marked `send_back`. A model only reads the change, since judging duplication or a parallel path takes judgement. Plain code decides whether the panel reads at all, routes the run from what it reports, and caps the loop.

```
fix: build → review → ship (merge)
```

## What the lens checks

The built-in `maintainability` lens (`src/skills/lenses.ts`) is the principal-engineer standard made concrete. It searches the checkout before judging, and each finding names the existing code it compares against (file:line), quoted in its evidence:

- duplication of an existing function or block;
- a parallel path instead of extending the existing one;
- a missed helper the repo already has;
- near-duplicates that should be one function with a parameter;
- dead code, exports, flags or files the change leaves unused;
- a config option or flag the code could decide itself;
- a needless new file;
- a file or function grown well past its neighbours;
- a rule in the wrong place, and errors swallowed silently.

The first six are major; a needless file, growth and naming are minor. The same lens is the `review-panel` preset's fourth lens, so signal-ui's panel gets the sharper text too.

## Routing (`src/panel/route.ts`)

A run entering `review` waits while the lens reads, as any fan-out stage does. When the round settles, in the same transaction:

- **No blocker or major finding**: on to `ship`. The stage note lists each minor finding (`f1 minor src/x.ts:9 [maintainability] …`, marked as reviewers' data) and says to fix the quick ones and list the rest under `## Review notes` in the PR body, or in the handoff for a local delivery. The findings stay in `findings.md` and `flowryn show <task>`.
- **A blocker or major finding**: back to `build` (the nearest build stage before it, `buildStageBefore`). The note lists the major findings and says to fix, commit and `stage begin review` again (with `--handoff-file` when the build stage owes a handoff, as the built-in one does), which starts a new round on the new change.
- **The cap.** The third round in a row with a major finding (the verifier's `FAILED_ROUNDS_LIMIT`), or a round at the same head as the round that sent the run back (the builder came back without a commit because it judges a finding wrong), does not send the run back. The stage starts as any panel stage does: the builder answers every finding (`fixed` with a commit, or `not-a-problem` with why) with `--answers-file` to leave it. The round's note says why. A false positive costs at most one more lens call.
- **A lens that did not report** (it failed, or timed out) blocks nothing. The run goes on to ship, the note names the lens and why, and the usual `panel_failed` P1 opens.
- Each routing appends `panel.routed` with the round, `to`, and the counts of major and minor findings (`answer` when the builder answers).

## Cheap by default

- **One lens**, on the project's `review_model` when set, else the run's model (the lens model rule every panel uses). The verify review's cap and deadline ($2, 10 minutes).
- **Small changes skip the panel.** `smallChange` (`src/verify/review.ts`) reads the diff from the merge base. A change with fewer than **10** added or removed non-blank lines outside documentation, or one that touches only documentation, is not read. Documentation is a path under `doc/` or `docs/`, or a `.md`, `.mdx`, `.markdown`, `.txt`, `.rst` or `.adoc` file. 10 is in the code (`SMALL_CHANGE_LINES`), not config: below it a maintainability review has little to find, and a setting would be one more option the code can decide.
  - Through the daemon: `stage begin review` (or `stage done`) on a small change settles the round at once with the note `skipped: <why>` and routes the run to ship, with no lens call.
  - Through the worker's verbs: `stage begin review`, `stage begin ship` and a delivery from build read the diff first (`smallChangeSkips`). On a small change they pass the review stage, start the next one in the same call, and record `panel.skipped` with the reason. So a one-line fix still ships in one turn, as it did before. A change that is not small is refused with `wrong_stage` when the call would skip the review, as for any panel stage. A diff that cannot be read never passes: the stage stands.

## Adding it to your own workflow

`send_back = true` on a fan-out stage turns on the routing and the small-change skip. Your workflows are untouched until you add it. Add the same stage to one of them with one line:

```toml
[workflows.signal]
stages = [
  { id = "build", skill = "flowryn-build-test" },
  { id = "review", fanout = [{ lens = "maintainability" }], send_back = true },   # new
  { id = "ship", pools = ["validation"], gate = "merge" },
]
```

A worker cannot make this change, since config is outside its sandbox. Edit `~/.flowryn/config.toml` and send `SIGHUP`. Runs already dispatched keep the workflow they were frozen with. `send_back` works with any lens list, `"review-panel"` included. It is refused (`config_invalid`):

- without a `fanout` that reads the change (a design panel reads a design);
- with a `gate`, since the routing replaces it;
- with no build stage before it (no pools, gate, fan-out, review or verifier).

A fan-out stage without `send_back` behaves as before: the builder answers every finding, and every change is read.

## Choices, and why

- **The existing panel, not a new reviewer.** Rounds, lenses, merging, the job lease, the wait reason, recovery, `show` and `fleet` all come from the fan-out stage. The new code is the routing (about 100 lines) and the small-change rule.
- **Routing in the settle's transaction.** The scheduler never sees a settled round at a stage it should leave. It is the verifier's routing (`requestStage` to `buildStageBefore`) and its cap, reused.
- **`send_back` is a stage key, not a preset.** Whether findings route the run or wait for answers is the workflow's choice. Tying it to a lens list would hide it.
- **The answer path as the cap's end, not a review gate.** The verifier escalates to a person. A maintainability finding the builder disputes twice is better settled by a recorded answer that `show` lists and the PR carries. It costs nobody's attention, and the landing verify's review still reads the final change.
- **Minor findings go to the PR body through the ship steer.** Flowryn does not write PR bodies: no-mistakes or the worker opens the PR. The steer is where the builder learns them.

## Tests

- `test/unit/panel.test.ts`, "a send-back stage (the fix workflow's review)":
  - fix runs one maintainability lens while the stage waits;
  - a major finding goes back to build with the finding, and the next round with only minor ones goes on to ship with them;
  - nothing found goes on, and a blocker goes back;
  - a small change and a docs-only change skip the lens;
  - a return without a new commit, and the third round in a row, start the stage for answers;
  - a failed lens goes on, with the item.
- `test/unit/panel.test.ts`, "smallChange": the threshold at 9 and 10 lines; blank, context and header lines; docs only; docs beside code; no diff.
- `test/unit/workflows.test.ts`: fix's shape, and `send_back` in a custom workflow with each refusal.
- `test/unit/stage-begin-handoff.test.ts`: a one-line fix passes the review from build (`panel.skipped`); without the small-change verdict, a delivery from build is refused.
- `test/integration/panel.test.ts`, "the fix workflow's review", through the CLI and a real daemon:
  - a major finding sends the run back to build;
  - coming back without a commit starts the stage for answers, then it delivers;
  - a docs-only change goes from `stage begin review` to ship with no lens call.
