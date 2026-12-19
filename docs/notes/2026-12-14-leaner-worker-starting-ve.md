# Lean worker start

- Status: done
- Open: the remember plugin's SessionStart handoff (~1.3k tokens) still reaches workers (no injection-only switch); built-in agents and leader-only tools workers never use are the next floor items

A Claude worker inherited every plugin, personal skill, MCP server and claude.ai connector of the user's own Claude config, and re-read their listings on every response (fix #3 of the cache-churn report, ~/.flowryn/data/why-worker-build-j8/report.md). The worker's per-run settings file now switches off everything on that list that is not kept, and every claude.ai connector and synced claude.ai skill. Your own Claude sessions and the leader are unchanged.

## The allow-list

`WORKER_KEEPS` in `src/harness/claude/lean.ts` is the one list, each entry with its reason. It was chosen from 14 days of worker transcripts (651 runs, 1,085 sessions) and every brief since 2026-11-14:

| kind | kept | why |
|---|---|---|
| plugin | remember | writes the user's daily history from worker sessions |
| plugin | security-guidance | hook only, warns on insecure code patterns |
| skill | design-gap-check, visual-qa, polish-review, state-machine-audit, design-taste-frontend | briefs name them; design-gap-check had 11 calls |
| mcp | context | read-only company lookups; 87 worker calls |

Never touched: the worker's stage plugin (`flowryn-stages@inline`), the project's own `.claude/settings*.json` plugins, `.claude/skills` and `.mcp.json` servers (a user item of the same name stays on too), and Claude Code's built-in tools and agents. Claude Code's own bundled skills, built-in plugins, Artifact tools and auto-memory are covered in "Claude Code's own" below.

To keep something more, add one row with its reason. There is no config key: no project needs one.

## Settings written (Claude Code 2.1.353)

At every launch and resume `leanSettings()` reads the user's config (`claudeUserDirs()`: `[workers.claude] config_dir`, else an inherited `CLAUDE_CONFIG_DIR` when the login is not pinned, else `~/.claude.json` and `~/.claude/`) and adds to the per-run settings:

- `enabledPlugins`: `false` for each plugin the user's `settings.json` turns on whose name is not kept, and for each of `BUILT_IN_PLUGINS_OFF`.
- `skillOverrides`: `"off"` for each directory in the user's `skills/` that is not kept (`synced/` excepted), and for each of `BUNDLED_SKILLS_OFF`. A kept or project skill of the same name stays on.
- `deniedMcpServers`: each top-level `mcpServers` name in the user's `.claude.json` that is not kept.
- `disableClaudeAiConnectors: true`, `syncClaudeAiSkills: false` and `autoMemoryEnabled: false`, always.
- `permissions.deny` gains `WORKER_DENIED_TOOLS` (`Artifact`), next to the toolkit's static denies (`workerSettings()` merges them; neither replaces the other).

## Claude Code's own (2026-12-18)

The first pass left about 13k tokens of Claude Code's own listings in every worker's first request. Each item below was checked live against 2.1.353:

- **Bundled skills** (`BUNDLED_SKILLS_OFF`, each with its reason): dataviz, update-config, keybindings-help, simplify, ship-local, steward, fewer-permission-prompts, claude-approvals, loop, schedule, eval-builder, run, init, claude-in-chrome, computer-use, artifact-design, artifact-diagramming, artifact-capabilities, deep-research, design-sync, verify, debug, batch, run-skill-generator. `skillOverrides: "off"` switches a bundled skill off; a name a later Claude Code drops is an ignored key (an unknown name starts cleanly). Kept: `code-review`, `security-review` and `claude-api` (briefs name them), and `workflow-authoring`: switched off, Claude Code inlines its 21k-char reference into the Workflow tool's description (+3.8k tokens). For the same reason `disableBundledSkills: true` was rejected, and `skillOverrides: "on"` does not bring a skill back from it. A unit test checks no name on the list is one a stage skill or the worker contract names as a skill.
- **Built-in plugins** (`BUILT_IN_PLUGINS_OFF`): `cc-plugin-easel@builtin` (the easel chart MCP server and its instructions) and `cc-plugin-plugin-authoring@builtin` (the plugin-authoring skill). The others (sec-default, agents-md, telemetry, privacy, flag, flag-gate, verbs) are not named.
- **Artifacts**: `permissions.deny: ["Artifact"]` drops the claude-artifacts server (its tool schemas, instructions and deferred names) and the built-in Artifact tool. Denying only the server (`deniedMcpServers`) brings back the built-in tool, which is larger (+1.1k tokens net). Workers made 2 publish calls in 953 transcripts over 14 days. Away, a worker hands a page to its leader: the worker tool map reads `user away: report finding: the page's path.` and the `review-page-away` refusal tells a worker that a stage page still goes through stage done with `lavish-axi --no-open` (docs/notes/2026-11-30-open-review-pages-q5.md). Leaders keep the artifact line.
- **Auto-memory**: `autoMemoryEnabled: false` (the setting name in 2.1.353's settings schema; `CLAUDE_CODE_DISABLE_AUTO_MEMORY` is the env form, not used) drops the user's MEMORY.md index and the memory instructions: leader facts no worker needs.
- **Remember plugin: unchanged.** remember 0.43.1 has no switch that skips only its SessionStart injection: its one per-session guard, `REMEMBER_NESTED_SUMMARIZER`, also stops the PostToolUse, UserPromptSubmit and SessionEnd capture that writes the user's history. Its injection is about 5.2k chars (~1.3k tokens) a worker. Options: (a) keep it (chosen); (b) the user lowers `thresholds.session_start_max_bytes` in the plugin store's `config.json`, which trims the user's own sessions too; (c) ask upstream for an injection-only env switch; (d) switch the plugin off for workers and lose their history.

no-mistakes' settings file (`noMistakesClaudeSettings`) spreads `leanSettings`, so its sessions also get the bundled skills, built-in plugins and auto-memory switched off; it drops `deniedTools` (a worker permission, not a settings key) and keeps the Artifact tools.

Live (2026-12-18, haiku, interactive session in this repo, this run's settings without Flowryn's hooks, same prompt, first request input incl. cache, two runs each):

| | before | after |
|---|---|---|
| First request input, interactive | 52,725 | 39,847 (−12,878) |
| First request input, `claude -p` | 42,347 | 37,526 (−4,821; `-p` loads neither claude-artifacts nor easel) |
| Skills in the session (`-p` init) | 32 | 16 |

The interactive after-session has no MCP instructions, no `claude-artifacts` or `mcp__easel` names, no MEMORY.md and none of the switched-off skills.

A `--settings` file beats user, project and local settings key by key for this session only, and `disableClaudeAiConnectors: true` applies from any settings file. A user `settings.json`, `.claude.json` or project file that is present but not a JSON object (or has a non-object `enabledPlugins`/`mcpServers`) fails the launch with the file's path. An absent file switches nothing off.

## Live results (2026-12-14, haiku, same prompt)

| | before | after |
|---|---|---|
| First response input, interactive session in this repo | 61,420 tokens | 50,683 tokens (−10,737) |
| First response input, `claude -p` in an empty folder | 43,502 | 29,111 (−14,391) |
| Listings (skills, agents, deferred tools, MCP instructions; chars/4) | 12,671 | 5,771 |
| Skills / agents / tools in the session (`-p` init) | 67 / 28 / 155 | 27 / 6 / 74 |
| MCP servers | context + 33 claude.ai connectors | context (+ built-in claude-artifacts) |

At the report's $180/week per 10k tokens of floor, about $190/week. Each key was checked on its own: `disableClaudeAiConnectors` drops the 33 connectors, `syncClaudeAiSkills: false` drops the 13 `anthropic-skills:*`, and a plugin switched off this way also drops its agents and SessionStart text.

A worker that asks for something left out sees Claude's own error, for example `Unknown skill: superpowers:brainstorming` (seen live); an MCP tool gives `No such tool available`.

## Tests

`test/unit/lean-worker.test.ts`: a non-kept MCP server is denied and `context` kept; user plugins not kept are off while kept, disabled and `@inline` ones are not named; user skills not kept are off, synced and project-shadowed ones are not; the project's own plugins and servers stay on; connectors are always off and no keep names a connector; a malformed file fails with its path; the config directories; every bundled skill on the list is off and the kept four are not named; a project or kept skill of a bundled name stays on; only the two built-in plugins are named; auto-memory is off and Artifact denied; no switched-off bundled skill is one a stage skill or the worker contract names; and the launch and resume settings files carry the keys, with the Artifact deny after the toolkit's. `test/unit/toolkit.test.ts` and `test/integration/toolkit.test.ts`: away, a worker is told to hand a page to its leader and a Claude leader to publish an artifact; `test/unit/harness.test.ts`: the worker and leader tool maps. The claude contract revision is 18.
