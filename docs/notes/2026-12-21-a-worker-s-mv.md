# A worker's Bash dialog is left to Claude's 120 s denial; an unresolvable rm target is refused first

- Status: done
- Open: holding a leader's urgent steer to a Claude worker while its dialog is open, and a stuck-worker notice for a dialog still up well past 120 s, are follow-ups; that Claude 2.1.353 does not ask on a `${NAME:?}`-led rm target is not run live (it would raise a real dialog)

The scout report why-unattended-workers-sc found that all 7 worker Bash dialogs since 2026-12-20 were Claude Code 2.1.353's built-in dangerous-removal check. It asks even under bypassPermissions and cannot be allowed by a permission rule. Claude denies an unanswered dialog by itself after 120 s and tells the model why; the workers went on 2 to 9 s later, and Flowryn's prompt-episode steer went out each time. The leader's urgent steers meanwhile landed as "[Request interrupted by user]" right after Claude's denial, because the blocked item told it to "answer the dialog in pane ...".

## What changed

- Item and explanation text (`src/lifecycle/prompt-wedge.ts`). For a Claude worker, the `blocked_prompt` line ends "Claude denies it within about 2 min and Flowryn steers the worker, so leave it" (one constant, `CLAUDE_DIALOG_ENDS`). The explanation's unblock lists Flowryn first ("Claude denies the dialog by itself within about 2 minutes; Flowryn then steers the worker ... Leave it: do not steer, stop or answer it."), then the captain-only note ("only you can answer the dialog in pane ..., if you want the command to run"). There is no leader entry, so `flowryn show`'s "next:" is Flowryn's. The lane stays P1: the user at the Mac may still want the command to run. Pi has no such timer, so its text is unchanged.
- Denial wording. `DENIAL_TEXT` also matches 2.1.353's "Permission for this command was denied", so a tool-failed carrying it reads as denied (and gets the steer) instead of answered.
- Hook rule `rm-target` (`src/policy/toolkit.ts`, after `script-edit`), Claude workers only. An `rm` (wrappers, `bash -c` and substitutions peeled by the normalizer) whose operand expands (a `$` or backtick outside single quotes, a `$(…)`, so a glob over one too) and is not led by `${NAME:?` is refused: "guard the variable: rm -f "${VAR:?}"/... (for a $(…) target, set VAR=$(…) first). Claude's removal check asks on an unresolvable target and nobody can answer it." Literal paths, globs over literals and `${NAME:?}`-led targets pass. A line that does not scan closed (`lineCloses` in `src/policy/shell.ts`: an open quote, backtick, `$(`, `<(`, `${` or subshell `(`) is left alone, as today. Leaders and Pi workers are not covered. The denial records the usual `toolkit.denied` event.
- Normalizer (`src/policy/shell.ts`): `Command.expanding` (copied from the raw command, as `globs` is) and `rawCommands(...).closed`.
- No static layer (`src/policy/static.ts` header): a settings prefix cannot tell a guarded target from an unguarded one, so any `Bash(rm *$*)` pattern would deny the guarded calls the rule asks for.

The rm shape was 58 of 38,076 worker Bash calls in 4 days (0.15%) and 3 of the 7 dialogs; the worker contract already asks for `${VAR:?}`.

## Rejected

- Refusing compound or multi-line calls: 91% and 5.9% of worker calls, all running fine, to catch 3 or 4 of 7 dialogs.
- Predicting Claude's "can't be sure it read this command the way the shell will" verdict (the other 4 dialogs: nested `$([ ... ] || ( ... ))`, zsh `${(C)...}`): it depends on Claude's parser and version, and every outside shape tried also matched working calls.
- Allow rules or `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS`: the check cannot be allowed by rules, and the switch removes the data-loss guard.
- Lowering the item's lane for Claude workers: it would hide a held tool from the user at the Mac; the text alone stops the leader acting.

Tests: `test/unit/toolkit.test.ts` "rule: rm-target" (refusals, allowed shapes, unclosed lines, leader and Pi, the reason, `lineCloses` and `expanding`); `test/unit/prompt-wedge.test.ts` (both denial wordings); `test/unit/explanations.test.ts` (the next step is Flowryn's for a confirmed and a suspected Claude dialog, the captain's for Pi); `test/integration/toolkit.test.ts` (one deny and one allowed guarded rm through the real hook).
