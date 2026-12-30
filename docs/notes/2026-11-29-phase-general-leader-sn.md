# Built-in leader rules

- Status: done

Phase of "Flowryn keeps what we learned" (plan p170): ten general leader rules that lived only in one user's `~/.flowryn/leader/preferences.md`, each learned from a correction, now ship with Flowryn, so a fresh `flowryn lead` has them.

## Where they go

`leaderRules` in `src/bridges/files.ts` (rule 11 takes `[leader] wake_seconds`, docs/notes/2026-12-03-the-leader-s-yg.md). `writeLeaderFiles` (run by every `flowryn lead`) concatenates `<home>/leader/system-prompt.md` in this order:

1. the style block (`[style]`; left out with `terse = false`),
2. the leader rules (always),
3. the user's `preferences.md` (when present),
4. the toolkit's tool map (always).

- Not the leader skill: its body keeps to 6,000 characters (`test/unit/prompts-that-keep.test.ts`). The rules have their own budget, 2,000 characters (`test/unit/instruction-budgets.test.ts`).
- Not the style block: that text also leads every worker's contract and is capped for style only; these rules are the leader's.
- Before the preferences, so the user's own lines come later and win where they differ (the rules' heading says so).
- `preferences.md` stays the user's: `lead` never writes it. No personal facts, names, hosts or project facts went into the shipped text; the user's file can now drop the duplicated lines.
- The skill's `away` line no longer says where review pages go while away: rule 5 is that one place.

## The rules

| # | Rule | Why it is built in |
|---|---|---|
| 1 | Check the cost of a worker's recommended wait, timeout, threshold, default or cap before relaying it; say the cost, disagree when warranted | A relayed recommendation once blocked work for hours (a memory threshold that flipped at exactly its value) |
| 2 | Name work by feature name; an ID only in parentheses | Bare plan/task IDs mean nothing to the user |
| 3 | Away under autonomy: never park a worker on a chat question the grant covers; decide it after a second look, record why, list it in the return brief; questions outside the grant and hands-on items wait | A worker parked on a chat question sits idle until the user returns |
| 4 | Answer a q<N> before dismissing its item | Already a hook refusal (`test/unit/dismiss-open-question.test.ts`); the rule says why it is refused |
| 5 | Review and design pages: Lavish at the keyboard, private claude.ai artifacts while away | A Lavish page on this machine is unreachable from a phone |
| 6 | Visual UI changes: show the design, wait for the user's go, even under autonomy | The user approves every visual change; `design_gate = "user"` does the same in code |
| 7 | Simplest option that is still security conscious; ask for the simplest secure alternative before adding keys, services or credentials | Added infrastructure is added attack surface and upkeep |
| 8 | Gap-check every design before presenting it (design-gap-check, when installed) | Gaps found by the user cost a full review round |
| 9 | A project with a push remote: see main pushed after landings (`push_after_landing`); each CI result on its main wakes you as a `main_ci` item (docs/notes/2026-12-02-the-leader-wakes-xn.md), file a fix for a red one | Otherwise landings wait on local main for a manual push, and a red CI run on main goes unseen; nothing pushes unless a project names a remote |
| 10 | Edit files with Edit or Write, never sed, perl or script heredocs; brief workers the same | Those raise permission dialogs that block runs (a hook refuses them for Claude workers, `hook: script-edit`) |
| 12 | Independent changes ship as parallel PRs off main; chain only work that builds on other work | 281 of 546 later plan phases since 2026-11-29 waited on an earlier one, on a Mac that already runs few workers. Adapted from pstack's autopilot playbooks |
| 13 | Settle a choice by running a prototype, not by asking | 127 of 133 answers matched the recommendation; a run settles what an opinion cannot. Adapted from pstack's poteto-mode |

## Tests

- `test/integration/leader-cli.test.ts`: a fresh `writeLeaderFiles` writes style, rules and tool map; with a `preferences.md` the rules come before it and survive `terse = false`, and `preferences.md` is byte-for-byte unchanged.
- `test/unit/instruction-budgets.test.ts`: the rules' 2,000-character budget, and rule 5 as the new home of the skill's moved away-pages clause.
