# Fixes from the adversarial review

- Status: done
- Open: not yet run live; the replay step is in the recommended verify block but not in the user's config.toml, which can take it only once the script is on main

A review on 2026-12-29 rebuilt what Flowryn did from its database, transcripts and GitHub (2026-11-29 to 12-29) and proved twelve problems by running code. This is what changed for each, with the number behind it. Fixes that belong to an earlier feature are described in its note.

| Problem | Change |
|---|---|
| Heads behind main went back to a worker (140 PRs) | The auto-merger waits for the delivering turn to end, then merges main itself: docs/notes/2026-12-10-an-auto-merge-3i.md |
| Routine events were raised as "needs you" (51% of 32 notifications a day) | Below |
| 18 of 193 Flowryn PRs repaired one merged in the week before | The hook replay, below |
| Unnamed test failures were filed one by one | Below |
| `script-edit` refused scratch files | docs/notes/2026-11-28-workers-heredoc-file-md.md |
| Leader rules promised a wake for each CI result on main, and rule 6 fought the away grant | Rules 3, 6, 9 and 11 in `src/bridges/files.ts` |
| 62 of 215 unattended answers showed no reason | Below |
| The worker contract suggested a cleanup the hook refuses | It shows `rm -rf "${d:?}"` |
| The rebase and force-push laws missed spellings git accepts | Flag clusters (`-qr`), prefixes (`--reb`, `--force-with`) and `-c pull.rebase=true`, in `src/policy/global-laws.ts` |

A red benchmark sent back as the PR's fault (50 of 98 send-backs came back unchanged, 37 of them `quick-bench`) needed no change: appsec-signal stopped running `quick-bench` on pull requests on 2026-12-28, and most other red checks were real.

## Notifications

- The P1 batch (`src/attention/notify.ts`) leaves out landings, and ready PRs the daemon is merging (`DAEMON_MERGING_SQL`, the test the leader's wake already used). They stay on the board and in the brief.
- Slot and host waits alert only when nothing is running: docs/notes/2026-11-06-no-silent-waits-vj.md.
- A GitHub outage is told after 5 minutes (`FORGE_ALERT_AFTER_MS`): 246 of 326 lasted 2 minutes or less. A refused token is told at once, since waiting never mends it. So is a rate limit whose reset is 5 minutes or more away: nothing reads GitHub before the reset, so no later read would tell it.

## Unattended answers

The reasons existed. `ask` has required each option's consequence since 2026-11-15, but the pass and its return brief read only the optional note. `reasonForChoice` (`src/lifecycle/decisions.ts`) is now the one reader: the note, else the chosen option's consequence, else the context. A question with none of them is left to the leader.

## Unnamed failures

bun prints `(unnamed)` for a failure outside any test: a setup hook, an import, a fault of the machine. Two or more files failing that way in one run, then passing alone, are one fault: `verify.flake` lists them as `environment`, with no `flaky_tests` row and no fix task. One alone is still filed, since it may be the file's own. Not filing until a second flake was rejected: at least 9 of 23 flake fixes changed product code.

## The hook replay

`bun scripts/replay-hooks.ts` runs every Bash command workers issued in the last 14 days (about 150,000, read from Claude's transcripts, about 40 s) through the toolkit rules of the working tree and of its merge base with origin/main, and prints how many verdicts each rule changed. The commands are only ever strings. When a rule changed, the branch's note must carry a line naming it, which its author adds after reading `--show <rule>`. A Mac with no transcripts fails the step: nothing was replayed.

It covers the hook's rules only. Alert and scheduling changes have no recorded input to replay that is as plain as a command; they still rest on their tests.

This change's own replay: `script-edit` allows 120 more commands. Seven of them also break a later rule on the same line, so that rule refuses them now.

Replay: script-edit, browser-session, rm-target

## Two pstack rules measured and left out

- **One verifier after a small fix.** Backtested on repeat review rounds since 2026-11-29, keeping only security and the lenses that sent the change back. For `signal-ui` fixes of up to 200 changed lines: 15 rounds in the month, $31 and about 3 minutes a round saved, and 3 of 13 real major findings lost. `fix` already runs one lens. Fewer than half of the serious findings in repeat rounds (101 of 232 at a new head) were at lines the fix had changed, so a reviewer of the fix alone would miss more.
- **Block only for a problem shown by a run.** A proof lens's blocker or major already needs a trigger, reachability and a consequence, and a checker tries to disprove it (docs/notes/2026-12-16-review-panel-findings-sg.md). Since 2026-12-17 builders fixed 306 serious findings and rejected 10, so requiring a run would mostly add cost.
