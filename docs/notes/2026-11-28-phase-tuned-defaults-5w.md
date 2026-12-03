# Tuned defaults: capacity, host check, landing, step deadlines, design gates

- Status: done
- Config: `[projects.<id>] design_gate = "review"` (a new value of an existing key)

Phase 2 of "Flowryn keeps what we learned" (plan p170): settings one machine had tuned by hand in `config.toml` are now the code's defaults, each in the one place that already defined its key, so a fresh `flowryn init` + `flowryn project add` runs the same way with no hand-edited tables. Every key still overrides its default exactly as before; a table that writes the old values resolves to the old values.

## The defaults

| Key | Old default | New default | Where | Why this value |
|---|---|---|---|---|
| `[capacity] worker` | 20 | 8 | `DEFAULT_POOLS`, `src/config/workflows.ts` | Tuned on a real fleet: 20 was more workers than one machine runs well alongside its verifies. |
| `[capacity] validation` | 5 | 2 | `DEFAULT_POOLS` | Tuned on the same fleet: two verifies at once on one machine. |
| `[capacity] docker_env`, `browser` | 5, 5 | 5, 5 | `DEFAULT_POOLS` | Unchanged: the tuned values were the defaults. |
| `[capacity.host] min_free_mem_gb` | 8 | 2 | `DEFAULT_HOST` | macOS keeps most memory as cache: a 4 GB floor sat at exactly 4.0 GB and held verifies for about 7 hours. The memory free level and the Docker VM pressure (`pressure = true`) catch a real shortage. |
| `[capacity.host] max_load_per_core` | 1.5 | 1.25 | `DEFAULT_HOST` | A loaded host stops granting a little sooner. |
| `[projects.<id>] landing` | local-only with verify steps: `"queue"` | local-only with verify steps: `"batch"` | `landingMode`, `src/verify/config.ts` | One verify for several ready branches, instead of one per branch. |
| `[projects.<id>] batch_max` | 8 (`MAX_BATCH`) | 4 (`DEFAULT_BATCH_MAX`) | `batchMax`, `src/verify/config.ts` | A red batch of 4 bisects in two rounds, and one bad branch holds back at most 3 others. 8 stays the upper bound. |
| `verify_step_timeout_min` (unset) | a step with no clean pass had no deadline of its own (only the run's) | 20 min for a step with no clean pass yet | `DEFAULT_STEP_TIMEOUT_MIN`, `src/verify/deadline.ts` | A first hang is cut at 20 min, not at the run's deadline. |
| `[projects.<id>] design_gate` (unset) | design reviews pass as other review gates | `"user"` when the run's workflow has a visual QA stage (`flowryn-visual-qa`), else as before | `designsAreUsers`, `src/policy/gates.ts` | A change the user will see waits for their go on its design, even under autonomy. |

## Choices

- **Landing where batches cannot apply.** A project that is not local-only stays `"manual"` (batches are local-only: `landing = "batch"` on a PR project is refused), and a project with no verify steps stays `"manual"` (there is nothing to verify a batch or a queue entry with). Both reasons sit in `landingMode`. A local-only project that leaves `landing` unset but writes `landing_train_depth` still queues, as it did before: the train depth only means something on a queue, so batching it would silently drop a value the user wrote. `batch_max` still needs `landing = "batch"` written: `verifyConfig` reads the table without the project's delivery mode, so accepting it unset would let a PR project carry a setting that silently does nothing. (`light_verify` is allowed on any landing mode since fewer-send-backs-uv, docs/notes/2026-12-02-fewer-send-backs-uv.md.)
- **Step deadlines keep their history.** The tuned machine set `verify_step_timeout_min = 20`, which gives every step 20 min. As a default that would have retired the history deadline (3× the slowest of the last 5 clean passes, at least 2 min), which cuts a hung 10 s step at 2 min instead of 20. So the 20 min applies only where history has nothing: a step's first runs. A project that sets `verify_step_timeout_min` still gets that value for every step. The step deadline is not part of the verify policy, so no existing verify pass stops being reusable. A step that legitimately takes longer than 20 min before its first clean pass is killed and retried once; the failure says `(no clean pass yet; verify_step_timeout_min unset)`, and setting the key fixes it.
- **`design_gate = "review"`.** With a default that depends on the workflow, an explicit value has to be able to say "not the user's" for a visual workflow, so the key gains its second value. `"user"` still opts any workflow in. An unreadable value (a typo, a malformed table) falls back to the default, so a visual workflow's design stays the user's: the rule fails closed, as before. The refusal names why: `[projects.<id>] design_gate = "user"`, or `its workflow has a visual QA stage; [projects.<id>] design_gate = "review" opts out`. The unattended pass's park reason (`USERS_DESIGN_WHY`) no longer quotes `= "user"`.
- **`flowryn init` writes no `[capacity]`.** It used to write the old defaults into config.toml, which pinned every fresh install to them. A re-run still fills keys missing from other sections and never touches an existing `[capacity]` table.
- **Not in this phase.** `verify_timeout_min` stays 30 (the brief's phase list names only the step deadline). `push_after_landing` keeps no default: nothing pushes unless a project names its remote.

## Existing config

A config that writes these keys resolves exactly as before (unit cases in `test/unit/workflows.test.ts`, `test/unit/landing-batch.test.ts`, `test/unit/verify-steps.test.ts`, `test/unit/design-gate-user.test.ts`). What changes for a config that leaves them unset:

- A host with no `[capacity]` table gets 8 workers and 2 validation slots, and a 2 GB / 1.25 host check.
- A local-only project with verify steps and no `landing` lands in batches of up to 4; write `landing = "queue"` to keep one verify per branch (and its landing train). One that already writes `landing_train_depth` keeps queueing with that train.
- A project with no `design_gate` whose runs use `feature-ui` (or any workflow with a `flowryn-visual-qa` stage) keeps its design reviews for the user; write `design_gate = "review"` to let them pass as before.

## Tests

`bun run typecheck`, `npx oxlint`, `bun test --changed=origin/main`. Each default has a unit case for the bare config, an explicit override, and the old table.
