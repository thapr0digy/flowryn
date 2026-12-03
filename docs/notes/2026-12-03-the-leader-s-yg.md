# The leader's loop wake-up is always the configured cadence

- Status: done
- Open: not yet seen live on a leader session hitting the deny
- Config: `[leader] wake_seconds`

The user asked (2026-12-03) that the leader's loop always wakes every 270 s. Built-in leader rule 11 told it to schedule a 2-3 hour heartbeat instead, and the leader picked 3600 s. A rule the leader keeps breaking becomes a check.

## The setting

`[leader] wake_seconds` (default `270`): the one delay a Claude leader's `ScheduleWakeup` may ask for. It must be an integer from 60 to 3600, the range ScheduleWakeup clamps to; anything else is `config_invalid` at load.

```toml
[leader]
wake_seconds = 270
```

## The check

The leader's PreToolUse hook (`preToolUse` in `src/leader/hooks.ts`, via `wakeDeny`) answers a `ScheduleWakeup`:

- `stop: true`: allowed, always (ending the loop is never blocked).
- `delaySeconds` exactly `wake_seconds`: allowed.
- anything else (another number, missing, a string): denied, with a reason that names the required number and what was asked, so the leader retries in the same turn.

The delay is denied, not rewritten: the leader learns the number, and the hook keeps one mechanism. Workers and Pi leaders are not affected (Pi has no ScheduleWakeup). The check runs in the daemon, next to the AskUserQuestion check, because it needs the leader role and the `[leader]` config; with the daemon down the leader's hook fails open and the wake-up runs unchecked. That is accepted for a pacing rule.

Rule 11 (`leaderRules(wakeSeconds)` in `src/bridges/files.ts`, written to `system-prompt.md` by `flowryn lead`) now says: schedule every loop wake-up at exactly `wake_seconds`; Flowryn's event wakes still come in between.

## Not covered

A loop paced by `CronCreate` (a cron expression, no delay) is not checked. If the leader starts using it to pace its loop, deny CronCreate for the leader in the same branch.

## Tests

`test/unit/leader-wake-cadence.test.ts` (the AGENTS.md law; fails at f96b886): 3600 s denied naming 270, 270 allowed, stop allowed, missing or non-numeric delay denied, a configured value enforced, the 60..3600 range. `test/unit/instruction-budgets.test.ts`: rule 11 states the number and the rules stay within budget at 3600.
