# The right prompt cache for each session

- Status: done
- Open: not yet run live: a real worker's and leader's transcripts showing the TTL each writes (Claude Code 2.1.334 reads both settings keys; their use from a `--settings` file is untested live); compare cache-write $ with November once a week of data is in

Plan "Cost: the same work for 15-20% less", its cache phase. Claude Code picks a prompt-cache TTL for each request. With no setting, an interactive session on a Claude subscription writes the 1-hour cache. That write costs 2 times the base input rate. A 5-minute write costs 1.25 times. Workers ran interactive, so every worker wrote the 1-hour cache. In November, 87M tokens written with the 1-hour TTL were read back within 5 minutes, which is $250 over the 5-minute rate. A worker is busy between its requests, so the 5-minute cache is enough for it. The leader sits idle between event-driven wakes (docs/notes/2026-12-02-the-leader-wakes-xn.md), so it keeps the 1-hour cache. This is a fixed setting per role, with no model and no config key: the role decides the TTL.

## What each settings file sets

Claude Code 2.1.334 has two settings keys: `promptCacheTtl` for the main conversation and `subagentPromptCacheTtl` for everything else (subagents, workflows, helper requests). Both take `"5m"` or `"1h"`. `promptCacheTtl` in src/harness/claude/adapter.ts builds both keys, and both settings files Flowryn already writes carry them:

| Session | Settings file | `promptCacheTtl` | `subagentPromptCacheTtl` |
| --- | --- | --- | --- |
| A Claude worker, at launch and resume | `<state>/runs/<run>/claude-settings.json` | `5m` | `5m` |
| The Claude leader (`flowryn lead`) | the leader's `claude-settings.json` (src/bridges/files.ts) | `1h` | `5m` |

- The leader's subagents take 5 minutes: a subagent finishes its work in one go, so a cache that outlives it is never read.
- `subagentPromptCacheTtl` also beats a TTL that an agent's own definition names.
- A `--settings` file outranks the user's settings files. Claude's environment variables still win: `FORCE_PROMPT_CACHING_5M`, `CLAUDE_CODE_PROMPT_CACHE_TTL` and `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL`, if the user exports them, beat these keys. Flowryn sets none of them.
- Pi has no such setting from Flowryn: a Pi worker or leader keeps Pi's own cache behaviour.
- no-mistakes' `claude -p` sessions take `5m`/`5m` through Flowryn's settings file for them, once the user passes it in no-mistakes' config (docs/notes/2026-12-02-cheaper-models-where-5y.md, "no-mistakes sessions").

## Tests

- test/unit/the-right-cache.test.ts: a launched and a resumed worker's settings carry `5m`/`5m`, as do settings built without run access; the leader's carry `1h`/`5m`; no-mistakes' settings file carries `5m`/`5m`.
- test/integration/model-choice.test.ts: a worker launched through the real daemon has both keys at `5m` in its settings file.
- test/integration/leader-cli.test.ts: `flowryn lead` writes the leader's settings with `1h`/`5m`.

The contract suite does not cover the cache, so `CONTRACT_REVISIONS` is unchanged.
