# Cheaper models where the work allows

- Status: done
- Open: not yet run live: a real Claude worker or leader reading `CLAUDE_CODE_SUBAGENT_MODEL` from its `--settings` file's `env` (Claude Code 2.1.353 reads the variable; the settings path is untested live); a real no-mistakes run with Flowryn's settings file
- Config: `[workers.claude] subagent_model`, `[leader] subagent_model`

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

## The leader's subagents

On 2026-12-18, a Claude leader's subagents (reviews, panels, research) cost about $114 a week, almost all on Opus. They now default to Sonnet too:

```toml
[leader]
subagent_model = "sonnet"   # the default; "haiku", a full id, or "inherit" (the leader's own model)
```

`flowryn lead` writes it as `env.CLAUDE_CODE_SUBAGENT_MODEL` in `~/.flowryn/leader/claude-settings.json`, the leader's `--settings` file. The rules are the same as the workers' key: the same default, the same check, and never `_FORCE`, so an Agent call's own `model` and an agent definition's pinned model still win. The key is separate from `[workers.claude] subagent_model`: the leader's subagents do different work, and a user may keep them on Opus without moving every worker. A bad value fails `flowryn lead` with `config_invalid` before the session starts. A Pi leader ignores it. An edit applies at the next `flowryn lead`.

## no-mistakes sessions

no-mistakes runs `claude -p` for each pipeline step: 309 sessions in 8 days, with a median of 7 responses, at $0.59 each. On a subscription, Claude writes the 1-hour cache by default, at twice the base input price, and a 7-response session never earns that back ($116 of $216). Each session also loaded every plugin, skill and MCP server the user had turned on.

Flowryn now writes one settings file for those sessions, `<state>/no-mistakes/claude-settings.json` (0600, in a 0700 directory, rewritten only when its content changes). It holds:

- the worker's lean keys (`leanSettings`, src/harness/claude/lean.ts; docs/notes/2026-12-14-leaner-worker-starting-ve.md), from the user's default Claude dirs (`CLAUDE_CONFIG_DIR`, else `~/.claude` and `~/.claude.json`). `WORKER_KEEPS` is unchanged, so security-guidance and remember stay on. Every Flowryn project that delivers by no-mistakes (by its own mode, or by a live task's override) is exempt: its own `.claude/` plugins and skills and its `.mcp.json` servers are never switched off. A repo Flowryn does not manage is not exempt (see the config line below).
- `promptCacheTtl: "5m"` and `subagentPromptCacheTtl: "5m"`. Claude Code 2.1.353 describes `promptCacheTtl` as the "prompt cache TTL for the main conversation (interactive, -p and SDK turns ...)", with "Unset = automatic: 1 hour on a Claude subscription".
- `attribution: { commit: "", pr: "" }`, so it also covers the PR attribution check (docs/notes/2026-11-08-never-commit-claude-ks.md).

There are no hooks, permissions, sandbox or env in the file, so it cannot widen what no-mistakes' sessions may do. The daemon writes it at start, and the launcher rewrites it before each no-mistakes ship's launch, so a plugin turned on since then is off again. If the user's Claude config is malformed, the last file stays and the daemon log says why; a stale file can only load extra plugins, never fewer.

Flowryn never edits no-mistakes' config. Pass the file once in `~/.no-mistakes/config.yaml` (`agent_args_override` is global-only), with the absolute state path. Because it is global, the file reaches every repo no-mistakes runs on this machine, including ones Flowryn does not manage. Those repos also lose the user's plugins and skills, and any of their own MCP servers named like one of the user's is denied (Claude denies a server by name in every scope). The doctor's advice says so. Leave the line out if that matters for such a repo:

```yaml
agent_args_override:
  claude:
    - --settings
    - /Users/<you>/.flowryn/state/no-mistakes/claude-settings.json
```

`flowryn doctor` checks it whenever a project delivers by no-mistakes:

- `no-mistakes lean settings`: ok when the last claude `--settings` is this file and the file exists. Otherwise it warns, giving the one-line fix with the real path. If the line names the file but the file is missing, every no-mistakes `claude -p` fails, and the warning says so (`flowryn daemon restart` writes the file).
- `no-mistakes PR attribution`: a `--settings` value can be inline JSON or a file path. A path is read as a file, so this file passes. The advised fix is the same line.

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

- `test/unit/cheaper-models.test.ts`: the default and its alternatives reach the settings file at launch and resume, without `_FORCE`; bad values are refused. The leader's key does the same in `flowryn lead`'s settings file, apart from the workers' key, and a bad value is `config_invalid`. Scout and deep-scout resolve to Sonnet and Opus over an Opus account; task and stage models still win; a Pi scout is unaffected; a config table that sets only effort keeps the built-in model; ship workflows gain no default.
- `test/unit/lean-worker.test.ts`: lean with several projects exempts each one; the no-mistakes file has the lean keys, the 5-minute cache and no attribution, keeps security-guidance, exempts no-mistakes projects and live overrides (not a landed one), is 0600, is rewritten only on change, and keeps the last file when the user's config is malformed. `test/unit/the-right-cache.test.ts`: its cache is 5 minutes.
- `test/unit/doctor-nomistakes.test.ts`: the lean-settings check (ok, missing line, another file, missing file) and attribution through a settings file path.
- `test/integration/model-choice.test.ts`: through the real daemon, a launched worker's settings file and `run.launched` event carry the subagent model, and `show` names it. A home with no config launches a scout with `--model sonnet` and a deep-scout with `--model opus`.

The contract suite does not cover subagents, the leader's settings or no-mistakes' sessions, so `CONTRACT_REVISIONS` is unchanged.
