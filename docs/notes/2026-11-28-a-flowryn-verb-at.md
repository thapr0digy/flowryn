# How long work takes: `flowryn timings`

- Status: done

`flowryn timings <project> [--since 7d] [--kind ship|scout]` answers "how long from start to landed (and pushed)" from the event log, so a leader no longer needs a raw query over `flowryn.db`. It is a read (it also works with the daemon down), project-scoped (`scope: project`), for leaders, readers and your terminal. Code: `src/attention/timings.ts`, next to `flowryn stats`, whose window, percentile and duration helpers it reuses.

## What it prints

- `tasks`: one row per run of the project that started, ended or is still open in the window, newest first; a run that landed before the window is left out even if its cleanup never ran (at most 200; a hit cap is a gap). Columns: task, title (from the backlog snapshot; the id once the task has left it), workflow, state, one column per stage seen in the window (investigate, design, build, review, qa, ship), `to_ready` (first `run.launched` → first `run.delivered`), `to_landed` (first `run.delivered` → `run.landed`), `to_pushed` (only when some run was pushed), `send_backs` (every send-back of the run, counted from `run.sent_back`; a bare `verify.sent_back` with no `run.sent_back` beside it counts too, docs/notes/2026-12-02-fewer-send-backs-uv.md) and `total` (run start → `run.landed`, so it includes waiting for a slot and gate waits).
- A stage's time is the sum of its spans: `stage.started` to that stage's `stage.done`, any `stage.delivered` (delivery ends the run's stages), the next `stage.started`, or the run's end. Ship after a send-back adds to ship. A stage still running is counted to now and marked `+` (`1.5h+`).
- `summary`: median and p90 (nearest rank, as `flowryn stats`) of build time by workflow (finished build stages only), start→landed by workflow, ready→landed, and landed→pushed when present. `send_backs`: how many delivered runs were sent back at least once, the rate, the count, the causes, and how many came back in the worker's own session (docs/notes/2026-12-02-fewer-send-backs-uv.md). Ready→landed, landed→pushed and the send-back rate count ship tasks only: a scout's report lands the moment it is delivered.
- `design_panel` and `review_panel`, when a round of that panel settled in the window (not with `--kind scout`): per lens, whether it pays off (docs/notes/2026-11-29-phase-findings-travel-24.md, docs/notes/2026-12-23-review-panels-run-hs.md). Counted from the panel and gate tables.
- `verify_reuse`, when a verify of the project finished in the window: how many reused a pass at the same tree instead of running their steps, and the step time skipped (docs/notes/2026-11-25-skip-a-batch-z7.md). Counted from the `verifications` table.
- `conflict_hotspots`, when a path conflicted in two or more send-backs of the window's runs: the paths that keep conflicting and the merge rule each wants (docs/notes/2026-12-02-fewer-send-backs-uv.md).
- `gaps`: a hit row cap, or that no push events exist yet.

## Choices

- Only event kinds, timestamps, `payload.stage`, a send-back's `cause` and `launch`, a conflict send-back's `files`, and, for push events, `payload.project` are read; no other payload, so nothing secret can print.
- landed→pushed matches a run's landing to the first `landing.pushed` event for its project at or after it (push-on-landing pushes once per landed batch, not per task). A project without `push_after_landing` (docs/notes/2026-11-28-push-main-to-5z.md) has no push events, so the column and summary row are left out and a gap says so.
- No new tables or indexes: runs are found from `runs` joined to `task_policy`, events per run through the `events_run` index, push events from the window's first seq (the binary search `flowryn stats` uses). On the live home a 2-day window of appsec-signal (50 runs) reads in about 200 ms.

## Tests

`test/unit/stats.test.ts` "flowryn timings": a fix with one send-back that landed and was pushed (stage sums, spans, push matched by project), a feature-ui run still building (open stage, left out of the build median), a scout (start→landed only), runs outside the project and window left out (an old landed run never cleaned up too), a delivery that names a later stage, `--kind`, the missing-push gap, and the refusals.
