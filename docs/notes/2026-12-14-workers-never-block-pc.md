# Workers never block a tool call longer than 270 s

- Status: done
- Open: the week-later check (gap rewrites in `flowryn cost` should fall from 19% of worker spend, $703/week, by about $488/week); helper agents (subagents) get the same cap without a background hold, so watch for one reporting before its moved job ends

Fix 1 of the worker cache-churn report (`~/.flowryn/data/why-worker-build-j8/report.md`). A worker's prompt cache lives 5 minutes. A tool call that blocks longer makes the next response rewrite the whole conversation. That cost $703 a week, nearly all of it blocking Bash waits of up to Claude's 10-minute cap: CI polls, `until grep log`, test runs, typecheck. Plain code and fixed text, no model.

## The live verdict (spike c17)

`spikes/claude/c17-bash-max-timeout.sh`, Claude Code 2.1.346, Haiku, row in `docs/m0-verdicts.md`:

- **`BASH_MAX_TIMEOUT_MS` is the wrong switch.** At 20000 it reached Bash (`echo` printed it), but a 40 s call with `timeout 600000` ran its full 40 s, and so did one with no timeout: the cap is never below the default timeout, 120 s when unset (spike c18, docs/notes/2026-12-31-a-worker-s-b7.md). The brief named it; this change does not set it. The Bash tool's text also says it bounds how long a background command may run, which could cut long test runs short (not tried).
- **`CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS` works.** At 20000, each foreground call returned at 20-21 s with `backgroundTaskId` and `backgroundOutputPath`, whatever its own timeout (600000, none, 30000). Every command ran on to its end, including the one whose own 30000 timeout had passed, and each end arrived as a `<task-notification>`. So a call is moved, not killed.
- A foreground `until [ -f … ]; do sleep 2; done` passes Claude's sleep guard and returns. A foreground `sleep 40 && …` is refused before it runs.

## What changed

- **The cap** (`src/harness/claude/wait.ts`): `WORKER_WAIT_MS = 270_000`. The Claude adapter's per-run env sets `CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS=270000` on launch and resume, the pane-env path c17 proved. The constant has its own module so the hook's toolkit rule can quote it without loading the adapter.
- **The worker contract** (Claude): "never end a turn to wait on a job: one over 4 min runs in background, checked every 270 s or less." Pi keeps "run it in foreground", since Pi has no background tool.
- **The pipeline lines** (Claude): "Drive it with ONE foreground no-mistakes axi run --wait 4m per call (Bash timeout 270000)". After `respond`, the worker reattaches with `axi run --wait 4m`. The 4-minute `--wait` returns a structured elapsed-wait result before the cap moves the call. The toolkit `pipeline` deny reason quotes the same call. Pi keeps the default 8-minute wait under `bash timeout 600`.
- **The background hold's refusal** says to wait "with a foreground Bash until-loop on its completion, 270 s or less a call". It no longer offers Monitor: a Monitor call returns at once, so a worker that only arms one ends its turn and is held again.
- **No extra hold code is needed.** `backgroundStartOf` already records a moved call, because its result carries `backgroundTaskId` (seen in c17), and the background hold then keeps the worker's turn open until the job ends.
- `CONTRACT_REVISIONS.claude` 13 → 14: the adapter's launch env changes. The worker contract budget grows from 435 to 445 tokens, and its own lines from 285 to 290, for the clause.

## Choices

- **No config key.** The value follows from the 5-minute cache and is not a matter of taste; reverting is one constant.
- **`BASH_DEFAULT_TIMEOUT_MS` is left alone.** A call with no timeout already returns after Claude's 2-minute default, under the cap.
- **Leader out of scope.** It already wakes every 270 s (`[leader] wake_seconds`).
- **Skills.** A search of `src/skills/` and the stage text found no other instruction to block on a long command. verify-claims already starts servers in the background.

## Tests

- `test/unit/harness.test.ts`: the per-run env carries the cap at launch and resume and leaves `BASH_MAX_TIMEOUT_MS` unset; the cap stays under the 5-minute cache and the 4-minute pipeline wait (plus 20 s) under the cap; the Claude and Pi contract and pipeline lines; the budget.
- `test/unit/toolkit.test.ts`: the `pipeline` deny reason names `--wait 4m` and `Bash timeout 270000`.
- `test/unit/background-hold.test.ts` and `test/integration/turn-end-guard.test.ts`: the hold's text.
- `test/unit/instruction-budgets.test.ts`, `test/unit/prompts-that-keep.test.ts`: the contract line and budget.
