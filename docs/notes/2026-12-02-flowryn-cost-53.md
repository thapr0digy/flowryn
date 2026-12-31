# Cost: what the work cost at API list prices

- Status: done
- Open: not run live on this machine's transcripts yet; Pi runs are not counted
- Config: `[upkeep] task_cost_alert_usd`

Phase 1 of "Cost: the same work for 15-20% less". It measures; it changes no work. Every figure is plain arithmetic on the Claude Code session transcripts on this machine, priced from one table, `src/cost/prices.ts`. Nothing is uploaded and no new credential or network call is made.

## `flowryn cost [--since 7d|24h|YYYY-MM-DD] [--project <id>] [--top 20]`

It prints dollars at API list prices for:

- the whole window, split into workers, leader, reported calls and token kind;
- each task: its total, its costliest stage, and its main driver;
- each stage and each model, with its share of the total;
- workers' idle re-writes: `idle_usd` per task and `idle_misses` per wait kind (docs/notes/2026-12-31-a-worker-s-b7.md);
- the leader: its sessions, its wakes, the median and p90 cost per wake, its quiet wakes (3 or fewer responses) and its cache-write dollars.

The leader, leader hook, reader, your terminal and a worker can call it. A worker may read only its own run's project, which is the maintainability scout's measure.

The verb has two halves:

- **Daemon.** The `cost.sources` read (`src/cost/verbs.ts`, `src/cost/sources.ts`) answers from Flowryn's own records. Under the caller's scope lens, it lists:
  - each run's Claude sessions (one per `run.worker_started`), and their restarts (those of source `resume` or `compact`);
  - the folder those sessions' transcripts are in (the transcript path the worker-start hook recorded, else the account's projects folder for its cwd);
  - its `stage.started` times;
  - each Claude leader conversation: one per Claude session id the leader's `leader.session_started` events name, plus the session row's latest. A /clear starts a new conversation under the same `L<n>` and lease, and each is counted. A conversation runs from its start event until one names another, so one replaced before the window, or started after it, is not read (its transcript may be long gone);
  - the `cost_usd` the panel lenses, gate validators and asks reported for their own `claude -p` calls.
- **CLI.** It reads and prices the transcripts in the caller's own process (`src/cost/report.ts`). The daemon never parses hundreds of megabytes on a read.

## The method: the November usage analysis's

- **Responses.** A response is an assistant line with `usage`. `<synthetic>` lines are skipped.
- **Dedupe.** Claude Code writes one response on several lines, so responses are deduplicated by `message.id` (else `requestId`). The kept line is the one with the most output tokens, at the earliest time.
- **Subagents.** A session is its `<session>.jsonl` plus `<session>/subagents/*.jsonl`. A subagent's responses count to the session that started it, under the same dedupe.
- **Cache writes.** The 5m and 1h writes come from `usage.cache_creation`. A write with no split recorded counts as 5m, Claude Code's default TTL when it was written.
- **Prices.** These come from the claude-api skill's model table (cached 2026-11-03), the same one the analysis used:
  - Opus 5.5 is $4 in, $20 out and $0.20 for a cache read.
  - Sonnet 5.5 is $2, $10 and $0.10.
  - Haiku 5.5 is $0.10, $0.50 and $0.01 (the cache read is assumed, as in the analysis).
  - Older models are in the table too.
  - A 5m write costs 1.25× input and a 1h write 2× input. Without a listed rate, a cache read is 0.1× input.
  - A model not in the table is counted and listed as a gap, not priced. Fast mode is not priced.
- **Stages.** A response counts to the last stage its run started at or before it. Panel and validator dollars count to their task, under a stage of that name. Asks count only to the totals, since they belong to no task.
- **Retries.** A task's later runs are its retries.
- **Shared sessions.** A session that two runs name counts once.
- **Leader wakes.** Each conversation's main-thread responses are split into wakes at gaps over 4 minutes. A leader subagent's dollars count to the leader total, not to a wake. The report's leader sessions are its conversations with a response in the window.
- **Main driver.** This is the largest of these shares of a task's dollars (a tie keeps the one listed first). The shares overlap, so they do not add up to the task's total:
  - long context: the cache-read dollars of responses that read over 125k tokens (`LONG_CONTEXT_TOKENS`). Workers compact at about 150k (`WORKER_COMPACT_WINDOW`), so a higher threshold would almost never fire for one. It stays over carried context's 100k, or long context would always outweigh it. It was 150k until 2026-12-31, when workers compacted near 267k, so shares from before and after do not compare;
  - carried context: a stage whose first response in a session already read over 100k tokens started holding the stage before's context. Each of that stage's responses in that session adds the cache-read dollars of the carried tokens (all its reads when it read fewer). A fresh session starts near 50k and never counts;
  - idle, relaunch, compaction and other cache miss: the cache-write dollars of a response that missed the cache. A miss is a main-thread response that is not its session's first, wrote over 50k cache tokens and read under half its context. Its reason is the first that matches:
    - relaunch: the first response after a `run.worker_started` of source `resume` (Flowryn resumed the session for a stage or after a death);
    - compaction: the first response after one of source `compact`;
    - idle: the gap since the session's response before it is over the cache lifetime, 1 h when the response wrote more 1h than 5m tokens, else 5 minutes;
    - other: none of these, such as a changed tool list or model.

    A session's first write and normal growth are not misses. Until 2026-12-18 every cache write counted as "cache churn", so every task showed it. Older `cost.day` and `cost.week` events keep that name, and the briefs print it as stored. A daemon from before this change sends no restarts, so its misses read as idle or other;
  - fan-out: subagent dollars;
  - retries: every dollar of the task's runs after its first.

## The daemon's cost pass (`src/cost/watch.ts`)

It runs on every upkeep pass, after the rest of the pass (hourly until 2026-12-31, when the cost cap needed fresher totals: docs/notes/2026-12-31-a-task-past-q7.md). A failure is logged and tried again the next pass.

- **Yesterday's cost.** Once a day it records yesterday's cost (local midnight to midnight, every scope) as one `cost.day` event: the total, workers, leader and the 10 costliest tasks. The morning briefing shows it:

  `Cost yesterday: $X at API list prices (workers $a, leader $b); top: <3 tasks>. flowryn cost`

  A scoped leader sees only its own tasks, without the fleet's totals.
- **Last week's cost.** On the first work day of a week it records the 7 days before as one `cost.week` event, which the first return brief of that week shows (docs/notes/2026-12-14-weekly-cost-receipt-mb.md).
- **Alerts.** A task with a run live now or ended within two hours is checked against `[upkeep] task_cost_alert_usd` (default 100; 0 turns it off). When the cost of all its runs passes that figure, the pass raises one `task_cost_high` item (P1, info) with a `cost.task_over` event, at most once per task. The pass keeps one transcript reader between passes, so a long run's file is parsed only from where the last pass stopped. A file that shrank is read again from the start. Forgotten files are dropped.

## The weekly maintainability scout

The scout's tool runs now include `$FLOWRYN_BIN cost --project <id> --since <week start> --top 10`. Its `## Measures` section lists the 10 costliest tasks, with each one's cost and main driver.

## Limits

- Only Claude transcripts are read. A Pi run is a gap line, not a figure.
- A session whose transcript is gone (removed, or kept under another account's login) is a gap line.
- Figures are what the first-party API would charge at list price. They are not what a subscription bills.
- Before 2026-12-14 the leader's start events did not name the Claude session, and the session row kept only the latest. Until then, a leader session counts only its last conversation: the 7-day report on 2026-12-14 showed 2 sessions and 7 wakes for a week of 270 s loops across 42 /clears. Flowryn never searched the projects folder for other leader transcripts, so those conversations stay uncounted.

## Tests

`test/unit/cost.test.ts` uses fixture transcripts only. It covers:

- dedupe and subagent attribution;
- 5m against 1h writes, and the missing split;
- the price math against the analysis's;
- incremental and truncated reads;
- stages, wakes and drivers, with one report row per driver and each cache-miss reason's rule;
- a /clear's second conversation under one lease, through the real SessionStart hook;
- the sources' gaps;
- the worker's project rule;
- the daily event and the once-per-task alert;
- the briefing line.

`test/unit/upkeep.test.ts` covers that it runs every pass. `test/unit/maintainability.test.ts` covers the scout's line.
