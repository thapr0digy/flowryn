# A config.toml edit reaches the daemon (config-reload)

- Status: done
- Open: the Pi harnesses have no PostToolUse hook, so a Pi session's edit still needs a SIGHUP by hand

Lesson l91: the daemon reads `config.toml` only at start and on SIGHUP, so an edit made by an agent sat unapplied until someone sent the signal (the 2026-11-28 config retune). The tool-call hook now closes that gap.

## What it does

After a Claude session's tool call writes the config file the daemon runs on (`<FLOWRYN_HOME>/config.toml`), its `flowryn hook post-tool` sends the daemon SIGHUP and waits up to 3 s for the reload the daemon records (`daemon.config`'s `reload`, the same status `flowryn config` shows). The outcome goes back to the agent as PostToolUse context, before its next step:

- `Flowryn (config-reload): config.toml changed; config reloaded`
- `Flowryn (config-reload): config.toml changed; rejected: <error>; the daemon keeps its last valid config`
- the daemon not answering (it reads the file when it next starts), the signal failing, or no recorded reload within 3 s: each says so and names the command to check.

A pending steer that post-tool would carry follows the outcome in the same context.

"Writes" is decided in the hook process by `writesConfig` (`src/policy/toolkit.ts`): an Edit, Write or MultiEdit of the file (Pi's `edit`/`write` shapes too), or a shell line that writes it (redirection, tee, cp, mv, sed -i, by the same `writtenFiles` the deny rules use). Reads and other files never reload.

## Choices

- Deterministic: a path match and the existing SIGHUP path. No new daemon verb: the hook reuses `daemon.ping` (pid) and `daemon.config` (reload status), so the wire format is unchanged.
- `config-reload` is a PostToolUse rule (`POST_TOOL_RULES`), not a denial. `HOOK_RULES` lists both kinds, and the laws step's `hook: <rule>` accepts either. It has no static layer in `src/policy/static.ts`: Claude's settings can deny a call but cannot act after one.
- Both roles: a worker's edit gets reloaded as a leader's does. The file on disk would be read at the next restart anyway, so holding the reload back would only hide the edit.

## Tests

- `test/unit/toolkit.test.ts` "rule: config-reload": which calls count as writing the config.
- `test/integration/toolkit.test.ts` "rule: config-reload": an Edit through the real post-tool hook, then `flowryn config` shows "matches the file" (at 37dedb3 it shows "differs"); a bad Write is rejected with the daemon's reason.
- `test/unit/laws.test.ts`: `hook: config-reload` is a rule the laws step confirms.
