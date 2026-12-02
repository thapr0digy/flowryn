# Auto-merge on green CI with no verify steps

- Status: done
- Open: not yet run live on appsec-signal; the leader deletes its verify keys after this lands

A yolo project that delivers direct-PR and has no `[projects.<id>] verify` steps now auto-merges its PRs once GitHub's checks are green. Its CI is the proof. Before this, a project with no verify steps got no daemon auto-merge at all, so a project could not move its checks to CI and drop its local verify.

Source: the verify-capacity scout (why-is-the-bn, 2026-12-02), proposal 2. The local `validation` pool is 2 slots on the Mac, and Signal's verify (Postgres and headless Chrome) took 41% of it. Signal's CI already runs every local step except `build-changed`.

## What qualifies

`autoMergeEnabled` (src/verify/config.ts) takes the run's delivery mode. Without verify steps it is true only when all of these hold:

- the run delivers `direct-PR` (a no-mistakes or local-only run never qualifies);
- `auto_merge` is unset (`auto_merge = false` still opts out) and the project is yolo;
- the task is yolo and not sensitive (`startAutoMerge`, unchanged).

`auto_merge = true` written without verify steps is still refused (`config_invalid`). The config alone cannot tell a PR project from a local one, and a local branch has no CI. A yolo direct-PR project needs no key.

## The row

`createAutoMerge` (src/verify/auto-merge.ts) starts the row at `waiting_checks`, with no verify request and no verification. Its `auto_merge.started` event records `policy: null`. `ciOnly(row)` marks such a row: it merges, and no verify stands behind it. Every other merging row reaches `waiting_checks` through a passed verify. The pr_ready line reads `auto-merge: no verify steps, waiting on checks`. A local branch, or a verify-only row (`merge = 0`), is refused with `verify_required` when the project has no steps.

The merge goes through the merge verb's own path with the daemon as caller. The gate is unchanged:

- **Red checks** are refused (`red_checks`), and the row is held with an `auto_merge_held` item. A check GitHub never started is still red. With no local verify to cover it, it is refused too.
- **Pending checks** wait. The wait is bounded as before: 6 h, or 1 h under `no_ci`, then `checks_timeout`.
- **No checks reported** also waits, under the same bound. The gate alone would pass a PR with no checks when the project has no verify steps, so a ciOnly row adds a rule: it merges only when GitHub reports at least one check and every check is green. The controller checks the watcher's evidence. Right before the merge, it checks the gate's own fresh read again.
- **Sensitive work** gets no row. The gate still refuses a yolo merge of sensitive work without a human approval.

A project with verify steps is unchanged. Its rows still queue, run and pass a verify first. If a project drops its verify steps while one of its rows is live, the row stays live, and the gate (now with no policy) merges it on green checks.

`hasVerifyGate` (src/lifecycle/landing.ts) is about how a scout's report lands, not about merges, so this change leaves it alone.

## appsec-signal

Once this lands, the leader deletes appsec-signal's `verify`, `verify_timeout_min`, `verify_step_timeout_min` and `release` keys from `[projects.appsec-signal]`. Its PRs then merge on green CI, and Postgres and Chrome stop running on the Mac. That config edit is the leader's, not this PR's.

## Tests

- test/unit/auto-merge.test.ts, "no verify steps: GitHub's checks alone": which projects qualify, the row's starting state and event, no row for sensitive or not-yolo work, a local branch or verify-only row refused, the bounded wait when no checks are reported, and a project with steps unchanged.
- test/integration/auto-merge.test.ts, "a yolo direct-PR project with no verify steps": against the fake GitHub, pending checks wait and green ones land (channel yolo, `local_green` null, no verify queued or run). No checks reported waits through several watcher passes without merging, then a red check holds the row with `red_checks`.
