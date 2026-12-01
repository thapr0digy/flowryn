# Keep the leader's preferences pruned

- Status: done
- Open: not yet run against the live preferences.md

`~/.flowryn/leader/preferences.md` is the user's file, folded into the leader's system prompt on every `flowryn lead` (src/bridges/files.ts). Nothing ever took a line out, so time-boxed grants ("granted until …") stayed for weeks after they ran out. Two plain-code rules now keep it in check (src/leader/preferences.ts). No model reads or edits the file, and Flowryn never rewrites it.

## Time-boxed lines: `(until YYYY-MM-DD)`

A list line (`-`, `*` or `+`) that ends with `(until YYYY-MM-DD)` is time-boxed:

```markdown
- Merge yolo PRs without asking while I'm travelling (until 2026-12-05)
```

- When `flowryn lead` writes `system-prompt.md`, it leaves out every such line whose date is before today. Today is the local date, the same rule learnings expire by (`localDate`, `archiveExpired` in src/leader/learnings.ts). A line dated today still counts.
- A line with no marker, a malformed or impossible date (`2026-02-30`), or a marker that is not at the end of a list line is kept as it is.
- At each leader session start, the hook lists the expired lines once, when they first drop: one `preferences_expired` item (P1) names every expired line still in the file, so the leader can delete them. A line that expires later opens a new item listing all of them. Dismissing the item without deleting the lines does not bring them back up. Deleting some of the lines narrows the open item to the ones still in the file; once the file holds no expired line, the open item resolves. A malformed meta value counts as nothing reported yet. Events: `leader.preferences_expired` (the newly expired lines), `leader.preferences_pruned` (how many were deleted). The lines already reported are kept in meta `preferences_expired_reported`.
- A running leader keeps the system prompt it was launched with until the next `flowryn lead`, so a line that expires mid-session is still in its prompt. The item is what tells it to stop: it says the lines "no longer apply: stop following them and delete them from the file". Refreshing the prompt mid-session is out of scope.

The leader skill tells the leader to end a time-boxed preference with the marker.

## Budget: 6,000 characters

`PREFERENCES_MAX_CHARS` (6,000, in src/bridges/skill.ts beside `SKILL_MAX_CHARS`, the leader skill's own budget). Expired lines are left out of the count. When the file goes over it, the session start opens one `preferences_over_budget` item (P1): "preferences.md is N chars, over 6,000: merge or drop lines". There is only ever one open, and it resolves at the first session start where the file is back under budget. Events: `leader.preferences_over_budget` and `leader.preferences_within_budget`, with the character count only, never the file's text. There is no config key for it.

Both item kinds name no task, so every scope's leader sees them whole (`PLAIN_GLOBAL_KINDS`).

## Tests

- test/integration/leader-cli.test.ts: a past-dated line stays out of the prompt, while future-dated, today-dated, undated and malformed lines stay in, and the file is unchanged. A session start's briefing lists the expired line.
- test/unit/attention.test.ts: over budget raises one item, which the briefing lists, and pruning resolves it. Expired lines never count toward the budget. Expired lines are listed once, re-listed together when another expires, narrowed on a partial delete, and resolved once deleted. A malformed reported-lines meta value is treated as empty.
