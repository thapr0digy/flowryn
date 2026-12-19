# Weekly cost receipt in the first return brief

- Status: done
- Open: not yet seen on a live Monday

The first return brief of each work week carries last week's cost, without anyone asking. It is plain arithmetic from the `flowryn cost` code (docs/notes/2026-12-02-flowryn-cost-53.md); no model.

## What it shows

Up to three lines, after the brief's Spend line:

```
Cost last week (Dec 7–Dec 13): $412.30 at API list prices: workers $350.10, leader $62.20; cache 74% (reads and writes). flowryn cost
Top tasks: Faster builds (web-1) $90.00 (carried context) · web-2 $61.50 (long context) · web-3 $40.25 (retries)
Leader: 212 wakes, 140 quiet ($9.30).
```

- **Cache share**: cache reads plus cache writes, as a whole percent of the week's total.
- **Driver**: each task's main driver, as `flowryn cost` names it.
- **Quiet wakes**: leader wakes of 3 responses or fewer, and what they cost.
- **Gaps**: `; N gaps` appears on the first line when the report could not read a transcript or price a model, so a short bill never looks complete.
- A scoped leader gets one line: its own top tasks. It never sees the fleet's totals or the leader's wakes, the same rule as the morning briefing's cost line. With none of its tasks in the top 10, it gets nothing.

## When

- **Recorded** by the daemon's hourly cost pass (`src/cost/watch.ts`), once, on the first work day of the week: a work day after a day off by `[away] work_days`. With no work hours set, or every day a work day, that is Monday. It covers the 7 full local days before that day (Monday to Sunday for `mon-fri`), priced by the same `costSources` → `readSessions` → `buildReport` path `flowryn cost` uses, and saved as one `cost.week` event. The numbers equal `flowryn cost` over those same days.
- **Shown** on the first return brief of its week: the brief of an away that ended after the receipt's window ends (local midnight of the first work day), within 7 days of it, with no other away ending in between. It is matched on the window, not on when the pass ran, so a pass that runs after the work start (the Mac asleep at midnight) still reaches that morning's brief, which is composed when it is read. A manual `flowryn back` on Monday morning counts, a reprint of that brief carries it again, and every later brief that week carries nothing.
- **A week with no runs** still records a receipt (`runs: 0`), so the pass does not price the week again each hour, and the brief shows nothing. Runs on any harness count: a week of Pi runs alone shows its leader's spend, with a gap for the runs it cannot price.

The daemon never reads transcripts while composing a brief: the brief only reads the saved event.

## Events

`cost.week`, source `daemon`, payload: `date`, `since`, `until`, `runs`, `usd`, `workers_usd`, `leader_usd`, `cache_pct`, `gaps`, `top` (up to 10 `{task, usd, driver}`), `leader` (`{wakes, quiet_wakes, quiet_usd}` or null). Numbers, dates, task ids and driver names only: never transcript text or titles. Titles are read from the task table when the brief is composed.

## Limits

- The daemon down the whole first work day: no receipt that week.
- A brief read before the pass records the receipt does not show it, and later briefs that week do not either.
- The window is full days, not the rolling 168 hours `flowryn cost --since 7d` covers when run later, so the receipt reads the same all day.

## Tests

- `test/unit/cost.test.ts`, "the weekly cost receipt": recorded once on the first work day with `buildReport`'s numbers for the same window; a `tue-sat` schedule records on Tuesday; a week with no runs records `runs: 0`; a week of Pi runs alone still counts them; the first return brief of that week carries the recorded numbers; cache share checked against a hand-priced week.
- `test/unit/away.test.ts`: `firstWorkDay` per schedule; in "the return brief", the first brief carries the block and a reprint does too, the next does not; a receipt recorded after the first away ended still goes to that brief; a brief cut for length keeps the receipt whole at its end; nothing with no runs, before the receipt or a week after; a scoped reader sees only its own tasks.
