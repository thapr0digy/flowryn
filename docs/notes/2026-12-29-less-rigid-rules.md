# Scripts are allowed, and reversible work does not wait for the user

- Status: done
- Open: not yet run live with a real leader; a workflow's review gates still need the user unless `gate_pass = "evidence"` is set

The user's ruling (2026-12-29): Flowryn's rules were too rigid, and waiting on a person made it slower. Two changes.

## Scripts

The `script-edit` hook rule and its static denies (`sed -i`, `perl -i`, inline scripts that write a file) are gone. They existed because Claude Code raised a dialog nobody answered. On 2026-12-29, Claude Code 2.1.358 ran a python heredoc write and a `sed -i` under `bypassPermissions` with no dialog, in interactive sessions as workers run. If a dialog ever returns, `src/lifecycle/prompt-wedge.ts` still catches it and steers the worker to save the script to a file. The worker contract and leader rule 10 now ask for a script on a bulk edit, tried on one file first.

A script edit of a backlog, an unguarded `rm` and the other toolkit rules are refused as before.

The review fixes of the same day (docs/notes/2026-12-29-flowryn-review-fixes.md) had first let the rule pass literal temp paths. This removes the rule, so its temp-path exemption goes too.

Replayed over the 3,602 commands workers ran on one Mac in the last 14 days: `script-edit` allows 42 more, all edits of project files or scratch, and no rule refuses anything new.

Replay: script-edit

## Who decides

The leader decides, with a recorded reason, and the briefing's "Decided for you" lists it. What changed:

| Question | Before | Now |
|---|---|---|
| Wording that only mentions delete, drop, token, secret, publish | the user's | the leader's, unless it names the act and what it would lose or expose (`USER_ONLY_PATTERNS`) |
| A no-mistakes finding about scope, product, an unknown kind or a file outside the diff | the user's | the leader's; still never settled by a rule |
| A no-mistakes gate Flowryn could not read | the user's | the leader's, unless the question is about CI |
| A ship waiting on CI | the user's | the leader's, except `accept-without-ci` |
| A review gate's questions | the user's | the leader's, unless the review is the user's own: a workflow with visual QA, `design_gate = "user"`, a plan or a sensitive task |

Still the user's: data loss, history rewrites, credentials, any security finding, outward messages and releases, merges the project keeps for them, a question the worker marked `--reserved`, sensitive tasks, and CI, rebase and push gates.

The daemon answers without judgement (deadlines, unattended mode, the validator, no-mistakes rules), so those paths keep the broad `RESERVED_PATTERNS`, as does any question from a sensitive task. Narrowing only affects what the leader may decide.

`decisions.reserved_class` now records a question's kind whoever answers it, so `default_classes` deadlines work as before.

## Review gates

A gate itself still passes only on the user's word, an away grant or evidence. To stop design and QA gates waiting, set `gate_pass = "evidence"` on the project (docs/notes/2026-11-23-phase-gates-pass-8f.md). That pass waits while a gate's questions are open; now the leader can close them.

## Your preferences

`~/.flowryn/leader/preferences.md` overrides the built-in rules, on each machine. A line there such as "Worker questions go to the user" keeps the old behaviour until it is changed.

## Tests

- `test/unit/decisions-policy.test.ts`: harmless wording is the leader's, irreversible acts are not, the daemon's broad patterns, the CI skip.
- `test/unit/prompts-that-keep.test.ts`: each finding class and who answers it.
- `test/unit/gate-questions.test.ts`, `test/integration/gate-questions.test.ts`: reserved and leader-owned review questions, and the verdict steer naming whose answers they are.
- `test/unit/toolkit.test.ts`: script edits allowed, a backlog edit still refused.
