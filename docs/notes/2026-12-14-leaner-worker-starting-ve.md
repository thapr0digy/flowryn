# Lean worker start

- Status: done
- Open: bundled Claude Code skills (about 1.9k tokens: dataviz, code-review, update-config, schedule, ...) are still listed; the user's own SessionStart hooks are the next floor item

A Claude worker inherited every plugin, personal skill, MCP server and claude.ai connector of the user's own Claude config, and re-read their listings on every response (fix #3 of the cache-churn report, ~/.flowryn/data/why-worker-build-j8/report.md). The worker's per-run settings file now switches off everything on that list that is not kept, and every claude.ai connector and synced claude.ai skill. Your own Claude sessions and the leader are unchanged.

## The allow-list

`WORKER_KEEPS` in `src/harness/claude/lean.ts` is the one list, each entry with its reason. It was chosen from 14 days of worker transcripts (651 runs, 1,085 sessions) and every brief since 2026-11-14:

| kind | kept | why |
|---|---|---|
| plugin | remember | writes the user's daily history from worker sessions |
| plugin | security-guidance | hook only, warns on insecure code patterns |
| skill | design-gap-check, visual-qa, polish-review, state-machine-audit, design-taste-frontend | briefs name them; design-gap-check had 11 calls |
| mcp | context | read-only company lookups; 87 worker calls |

Never touched: the worker's stage plugin (`flowryn-stages@inline`), the project's own `.claude/settings*.json` plugins, `.claude/skills` and `.mcp.json` servers (a user item of the same name stays on too), and Claude Code's built-in tools, agents and bundled skills (`claude-api`, `security-review`, ...). `claude-artifacts`, which the worker contract names for review pages while the user is away, is built in and stays (checked live).

To keep something more, add one row with its reason. There is no config key: no project needs one.

## Settings written (Claude Code 2.1.346)

At every launch and resume `leanSettings()` reads the user's config (`claudeUserDirs()`: `[workers.claude] config_dir`, else an inherited `CLAUDE_CONFIG_DIR` when the login is not pinned, else `~/.claude.json` and `~/.claude/`) and adds to the per-run settings:

- `enabledPlugins`: `false` for each plugin the user's `settings.json` turns on whose name is not kept.
- `skillOverrides`: `"off"` for each directory in the user's `skills/` that is not kept (`synced/` excepted).
- `deniedMcpServers`: each top-level `mcpServers` name in the user's `.claude.json` that is not kept.
- `disableClaudeAiConnectors: true` and `syncClaudeAiSkills: false`, always.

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

`test/unit/lean-worker.test.ts`: a non-kept MCP server is denied and `context` kept; user plugins not kept are off while kept, disabled and `@inline` ones are not named; user skills not kept are off, synced and project-shadowed ones are not; the project's own plugins and servers stay on; connectors are always off and no keep names a connector; a malformed file fails with its path; the config directories; and the launch and resume settings files carry the keys. The claude contract revision is 14.
