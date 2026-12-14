# Leader-only plugin switch-off

- Status: done
- Open: not yet run live (a `flowryn lead` launch with the list set, checking the skill listing)
- Config: `[leader] disable_plugins`

A Claude leader started with about 78k tokens in context before any work, much of it plugin skill and agent listings. `[leader] disable_plugins` names Claude plugin ids the leader session starts without. Your own Claude sessions keep every plugin; workers start lean by their own allow-list (docs/notes/2026-12-14-leaner-worker-starting-ve.md).

```toml
[leader]
# The user's chosen list (2026-11-30). Kept on: claude-md-management, code-review-anthropics, security-guidance, remember.
disable_plugins = [
  "claude-security@anthropic-plugin-directory",
  "superpowers@anthropic-plugin-directory",
  "hookify@anthropic-plugin-directory",
  "feature-dev@anthropic-plugin-directory",
  "superdesign@anthropic-plugin-directory",
  "code-simplifier@anthropic-plugin-directory",
]
```

## How it works

`flowryn lead` writes `<home>/leader/claude-settings.json` on every launch (src/bridges/files.ts) and passes it with `--settings`. With a non-empty list, `leaderSettings()` (src/bridges/claude/settings.ts) adds `enabledPlugins` with each id set to `false`. With an empty or missing list there is no `enabledPlugins` key, so the file is the same as before. Worker settings (`workerSettings`, src/harness/claude/adapter.ts) never read the key. `~/.claude/settings.json` is never edited.

A config edit takes effect at the next `flowryn lead` launch, not in a running leader: Claude reads the settings file once, at startup.

## Precedence (checked against Claude Code's docs, 2026-11-30)

- The settings page (code.claude.com/docs/en/settings) puts the `--settings` file above user, project and local settings and below managed settings: "A key you set there overrides the same key in your project and user settings files, and a key you leave out keeps its value from those files."
- The plugin loading page (code.claude.com/docs/en/plugins/loading.md) says `enabledPlugins` sources "merge key by key. For each plugin id, the value that applies is the one from the highest-precedence source that mentions the id."
- So `"superpowers@anthropic-plugin-directory": false` in the leader layer turns superpowers off for that session only, and plugins the list leaves out keep your user setting.
- A `--plugin-dir` plugin has the id `<manifest name>@inline`, and `"<name>@inline": false` would turn it off. Flowryn's own leader plugin loads that way as `flowryn-leader@inline`.

## Validation

`leaderDisabledPlugins()` (src/config/leader.ts) reads the key from the same `[leader]` table as the leader clocks. Unknown `[leader]` keys are still refused. The value must be a list of non-empty strings. An entry whose name part (before `@`) is `flowryn-leader` is refused with `config_invalid`, because that plugin carries the leader's own skills. The key can only turn plugins off, never on. `flowryn lead` validates the list before launching, so a bad list fails there with `config_invalid`.

Pi leaders ignore the key: Pi has no Claude plugins. The list is still validated.

## Tests

test/unit/static-layers.test.ts: a list gives those ids `false` and leaves the leader clocks and worker settings alone; an empty list gives no `enabledPlugins` and the same settings as before; `flowryn-leader` (bare or `@inline`), a string, a number and an empty id are refused with `config_invalid`.
