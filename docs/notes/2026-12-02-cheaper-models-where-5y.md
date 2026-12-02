# Cheaper models where the work allows

- Status: done
- Open: not yet run live: a real Claude worker reading `CLAUDE_CODE_SUBAGENT_MODEL` from its `--settings` file's `env` (Claude Code 2.1.334 reads the variable; the settings path is untested live)
- Config: `[workers.claude] subagent_model`

In November, subagents ran on Opus and cost $1,989. Research and visual-review scouts cost $1,111. This change puts both on a cheaper model when the work does not need Opus. It is plain lookups; no model decides anything. It is phase 3 of the plan "Cost: the same work for 15-20% less".

## A worker's subagents

```toml
[workers.claude]
subagent_model = "sonnet"   # the default; "haiku", a full id such as "claude-haiku-5-5", or "inherit"
```

Every Claude worker's settings file (`<state>/runs/<run>/claude-settings.json`, passed with `--settings`) now has `env.CLAUDE_CODE_SUBAGENT_MODEL` set to this value, both at launch and at resume. Claude uses it for a subagent (search, read, explore, general-purpose) whose definition names no model. `inherit` puts subagents back on the worker's own model. Unset, the key is `sonnet`. An alias follows the newest model of its family. The value is checked like every model name (letters, digits and `. _ : / @ [ ] -`). An empty or malformed value is refused with `config_invalid`.

- **Not forced.** Flowryn never sets `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`. An agent that sets its own model keeps it: Explore stays on Haiku, and a plugin agent pinned to Opus stays on Opus. A worker can still pass `model` on its Agent call.
- **One key, not per account or workflow.** Subagents do the same kind of work for every run. A run that needs a different model sets `inherit`.
- **Claude only.** Pi has no subagents, so a Pi launch writes nothing.
- **`flowryn show <task>`** prints `subagents: sonnet ([workers.claude] subagent_model)`, beside `model` and `effort` and from the same event (`modelView`): the `subagent_model` the Claude adapter's launch plan reports, recorded in `run.launched`. A run launched before this change, a Pi run (its plan reports none), or a run not launched yet has no such line.
- A config edit applies at the worker's next launch or resume, as `model` does.

## Scouts by workflow

There are two built-in scout workflows. The leader picks one with `dispatch --kind scout --workflow …`. Flowryn never guesses the model from the brief.

| Workflow | Model (Claude) | For |
| --- | --- | --- |
| `scout` (the default for `--kind scout`) | `sonnet` | visual reviews, gap scouts, area reviewers, research |
| `deep-scout` | `opus` | threat models, security reviews, hunts |

Both have one `investigate` stage and end in a report. A plan phase with `workflow: deep-scout` is a scout phase. The model is the workflow's default (`[workflows.<id>.claude] model`), so it beats the account's and `[workers.claude]`'s. A task's own model (`dispatch --model`, a phase's `model:` line) and a stage's own `model` still win, as in docs/notes/2026-11-06-effort-and-model-gn.md. A Pi scout ignores the default. Design stages and ship workflows have no default and keep the account's model (Opus on the user's config).

To change a scout's model, use config. A `[workflows.scout.claude]` table changes only the keys it sets, so `effort = "high"` alone keeps Sonnet. This holds for every built-in workflow's defaults, and also when the table rewrites the stages. To put a scout back on Opus:

```toml
[workflows.scout.claude]
model = "opus"
```

## A mechanical phase on Sonnet

A plan phase's `model:` line (docs/notes/2026-10-24-model-and-effort-sc.md) runs a mechanical phase on Sonnet, such as a rename, a config move, or a test-only phase:

```markdown
## Phase 3: rename the store's columns
model: sonnet
...
```

The line is the task's own model. It applies to **every** stage of the phase, not only build. The one exception is a review stage, which runs on the project's `review_model` when one is set. Use it only when the whole phase is mechanical. For Opus on the design and Sonnet on the build, give the workflow's stages their own `model` instead (`stages = [{ id = "design", model = "opus" }, { id = "build", model = "sonnet" }, ...]`).

## Tests

- `test/unit/cheaper-models.test.ts`: the default and its alternatives reach the settings file at launch and resume, without `_FORCE`; bad values are refused. Scout and deep-scout resolve to Sonnet and Opus over an Opus account; task and stage models still win; a Pi scout is unaffected; a config table that sets only effort keeps the built-in model; ship workflows gain no default.
- `test/integration/model-choice.test.ts`: through the real daemon, a launched worker's settings file and `run.launched` event carry the subagent model, and `show` names it. A home with no config launches a scout with `--model sonnet` and a deep-scout with `--model opus`.

The contract suite does not cover subagents, so `CONTRACT_REVISIONS` is unchanged.
