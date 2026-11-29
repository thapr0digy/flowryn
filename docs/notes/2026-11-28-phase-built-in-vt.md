# Built-in workflows: feature-ui's fresh review, and auto

- Status: done

Phase 1 of "Flowryn keeps what we learned" (plan p170): two workflow shapes that lived only in one machine's `config.toml` are now built in (`DEFAULT_WORKFLOWS`, `src/config/workflows.ts`), so a fresh `flowryn init` has them with no `[workflows.*]` table.

## What changed

| Workflow | Stages | Why this default |
|---|---|---|
| `feature-ui` | design (review) → build → **review** → qa (review) → ship (merge) | The new `review` stage (`fresh = true, review = true`, no skill) starts a new session that reads the builder's work with fresh eyes, and catches what the builder missed before QA spends a Docker and browser slot on it. |
| `auto` (new) | design → build → ship (merge) | For autonomous projects: the design is still written (flowryn-design) but not gated, so a run goes on without waiting for a person; the merge gate stays, so nothing lands unverified. |

- The review stage runs on the project's `[projects.<id>] review_model` when set (frozen onto the stage at dispatch, `freezeWorkflow`), else on the builder's model, exactly as a configured review stage does.
- `feature-ui`'s qa stage keeps its own review gate. Changes asked at it still go back to build, not to the review stage in between: `gate changes` (and the gate validator) now pick the nearest earlier ungated stage that is not a review stage (`changesTarget`, `src/lifecycle/stages.ts`), so the fix passes the review again on its way back to QA. A workflow whose only earlier ungated stages are review stages goes to the nearest of them, as before; `gate changes --to <stage>` still overrides.
- A review stage without a skill of its own (the built-in one) gets its steps in the stage text (`REVIEW_STAGE_TEXT`, `src/lifecycle/stages.ts`): read the spec, the builder's handoff and the whole diff, run the affected checks, fix findings in new commits, report what it cannot fix.
- A flowryn-design stage without a review gate (`auto`'s) gets `UNGATED_DESIGN_TEXT` in its stage text: skip the skill's questions, hosting and `stage done` steps, decide every question itself, and write no `plan.md` (a plan rides with a review gate, so later phases go in the spec's Approach as follow-ups), then `stage begin build`. Its spec is not checked by `stage done`, as for any ungated stage.
- `auto`'s build stage carries the flowryn-build-test skill, like `feature`'s, so it writes the handoff the next stage reads.
- `design_gate = "user"` is untouched: `auto` has no design gate at all, so it is for projects without visual design reviews; a project whose visual designs must wait for a person keeps `feature-ui`.

## Existing config

A `[workflows.<id>]` table still replaces the built-in of the same id, so nothing that is configured today changes meaning:

- A `[workflows.feature-ui]` table keeps its own stages (no review stage is added to it).
- A `[workflows.auto]` table wins over the built-in `auto`.
- A run already dispatched keeps the workflow frozen on it; only a run with no frozen workflow (from before M5) falls back to the built-in by id, and a pre-M5 `feature-ui` run is long finished.

Now redundant, and safe to delete from a config once its pins are moved:

- A `[workflows.auto]` table of design (flowryn-design, no gate) → build → ship (validation, merge): the built-in is the same, plus the build skill.
- A table that copies `feature-ui` and adds the fresh review stage between build and qa: that is now `feature-ui` itself. Per-stage `model`/`effort` pins it carries can move to `[workflows.feature-ui.claude] model/effort` (workflow-wide) or stay in a table that replaces `feature-ui`. One difference to check before deleting: the built-in qa stage has a review gate.

## Not changed

- The leader skill (`src/bridges/skill.ts`) is at its 6,000-character budget, so its `--workflow` list still names feature, feature-ui and fix; `flowryn dispatch --help`, `flowryn project add/set --help` and shell completion list `auto`.

## Tests

`test/unit/workflows.test.ts`: a fresh config resolves to feature-ui's five stages (review stage shape, review_model frozen onto it) and to `auto`; a config with `[workflows.auto]`, a feature-ui copy with a review stage under another id and its own `[workflows.feature-ui]` resolves exactly as before. `test/unit/prompts-that-keep.test.ts`: the ungated design and skill-less review stage texts. `test/integration/completion.test.ts` lists `auto` and the `review` stage.
