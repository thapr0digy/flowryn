# Security work moves to its defensive account after a safeguard stop

- Status: done
- Open: not yet run live against a real safeguard stop; the turn-end path (Stop or StopFailure carrying the safeguard text in `last_assistant_message`) is read from Claude Code 2.1.334's hook schema, not seen live; the reconciler's suspected-dialog backstop (no permission_prompt hook) reads no screen, so a dialog only it sees stays the user's
- Config: `[projects.<id>] safeguard_account`

On 2026-12-01 a hunt worker of a security project stopped at Claude's safeguard dialog ("Opus 5.5's safeguards flagged this session … Switch to Opus 4.8 and keep going whenever this happens?"). Flowryn held it at `blocked_dialog` for the user, as it does every dialog. The user asked that security work go on its defensive-access account instead of stalling or dropping to another model.

```toml
[projects.offsec]
account = "claude-std"                 # where its runs start
safeguard_account = "claude-defense"   # where a run Claude's safeguards stop goes on
```

`safeguard_account` must be a declared Claude account (`[accounts.<id>]` with `harness = "claude"`); anything else refuses the config at load. Only the project that names it can move onto it, so the defensive login never serves other work. A project without the key is unchanged: the dialog is the user's.

## What happens

1. **Detection, plain text.** Claude Code 2.1.334 puts the question up as a forced AskUserQuestion permission, so its `permission_prompt` notification fires and the hook reads the pane, as for any dialog. `SAFEGUARD_TEXT.dialog` (`src/lifecycle/safeguard.ts`) matches the dialog after the box borders and line wraps are flattened; `test/fixtures/safeguard-dialog.txt` is the real pane (event 208649). A turn that Claude ends on a safeguard stop is matched by `SAFEGUARD_TEXT.stopped` in the Stop or StopFailure hook's `last_assistant_message`. The "safeguards stopped the response above · continuing once" retry notice alone on a screen is not a stop: Claude retries once by itself.
2. **The move.** Flowryn answers nothing. In one transaction the run's account becomes `safeguard_account`, its pending prompt episode is voided, a `run.safeguard_moved` event is appended, and its current stage is requested again with a fresh session (`pending_launch = stage`, as a fresh stage or a send-back does). The scheduler grants it as any launch (the target's sign-in check, usage pause and quota floor included), stops the old worker by its identity and starts a new session on the target account in the same worktree, branch and stage. The scope rule holds: a target outside the project's scope is never used.
3. **The handoff.** Claude keeps a session inside its account's directory, so the new session cannot resume the old one. Its task file carries a note before the brief: which accounts, the commits on the branch since its base, `git status`, a report draft if one exists, and the old pane's last 30 lines (secrets redacted), then "Continue from here". The git reads run before the hook's transaction through `runTool` (bounded).
4. **One info item:** `safeguard_moved`, "moved <task> to <account> after a safeguard stop (it was on <account>)".
5. **No loop.** A run already on `safeguard_account`, or one the target cannot take (out of scope), is held instead: a `run.safeguard_held` event and a `safeguard_held` P1 naming the pane. A held dialog also keeps the usual `blocked_prompt` (it holds liveness at `blocked_dialog`, and the restart guard, idle-carry and the dialog-gone clearing key on it); both items clear together when the worker works again, the dialog goes, or the run ends. A held turn end (no dialog up) gets only `safeguard_held`.

A run that is launching, cancelling, already replacing its worker, or not at work on a stage is left alone: the dialog is handled as before.

## Choices made in the build

- **The same run, not cancel and redispatch.** The brief said to end the run as cancel does and relaunch the task. Flowryn already replaces a worker in place for a fresh stage: the run, worktree, branch, leases and backlog state stay, and the scheduler's grant starts the new session. A cancel and a new dispatch would park and re-queue the task and drop its run history, for the same end.
- **The reconciler** no longer opens a suspected-dialog item for a worker that is being replaced (`pending_launch` `stage` or `relaunch`): that worker is stopped by its identity, so its dialog is nobody's to answer. This covers the seconds between the move and the grant, and any fresh stage.
- **The leader skill is unchanged:** a `safeguard_held` P1 is relayed to the user like any dialog, and a `safeguard_moved` line is informational.

## Tests

- `test/unit/safeguard.test.ts`: detection on the real pane and at another wrap width, an ordinary dialog and the retry notice not matched, the turn-end text; the config refusals; the move (account, fresh stage, handoff note, item, event), the no-loop hold, an out-of-scope target held, no setting and a run already being replaced left alone; the handoff's redaction and fences.
- `test/integration/safeguard.test.ts`: through the real daemon, scheduler and launcher with the fake harness (`FAKE: prompt` showing the dialog). With the setting, the worker on `claude-std` is replaced by a session on `claude-defense` whose pane has that `CLAUDE_CONFIG_DIR` and whose task file holds the handoff; the new session hits the dialog again and is held with the P1, with no second move. Without the setting, only the usual `blocked_prompt` opens and the account stays.
