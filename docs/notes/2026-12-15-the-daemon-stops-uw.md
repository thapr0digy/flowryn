# Event log indexes and the slow-statement log

- Status: done
- Open: task-only event lookups (`flowryn show`'s recent events, on demand) still scan; add `events(task_id, seq)` if `db: slow statement` shows them

## The stall

On 2026-12-14 ~23:32 UTC and 2026-12-15 06:43–06:53 UTC flowrynd stopped answering its socket for about ten minutes at 78–98% CPU. A 3 s stack sample put 1716 of ~1750 samples under one `sqlite3_step` on the JS thread, walking table pages with `pread`. The daemon log for both windows shows the host swapping ("0.1 GB available", `ps` and `colima ssh` timing out), so page reads went to disk.

The cause: `events` (335,051 rows, 112 MB of pages on the 2026-12-15 backup) had one index, `events_run(run_id, seq)`. Every lookup by `kind` without a run (about 60 statements: "latest event of kind X", "count of kind X for this auto-merge", briefing's "kinds since T", the corrections steer join, landing batch and flake/route rerun checks, shared failures, lavish recovery, cost watch, parked work, restart, repin) was `SCAN events`, many of them per item in a loop on periodic passes. Each scan read the whole 112 MB; under memory pressure, from disk.

## The fix

Migration 83 `events-kind-index`:

```sql
CREATE INDEX events_kind ON events(kind, seq);
CREATE INDEX events_run_kind ON events(run_id, kind, seq);
```

`events_run_kind` is needed because with `events_kind` alone and no `ANALYZE` statistics, SQLite picks `events_kind` for `run_id = ? AND kind = ?` and reads every row of a common kind (run.liveness, run.explained: tens of thousands) instead of one run's events. With two equality columns it prefers `events_run_kind`. `events_run` stays for `run_id = ? ORDER BY seq`. Statistics were rejected: they go stale and need a recurring job.

`firstSeqAtOrAfter` (src/attention/stats.ts) read `MIN(seq), MAX(seq)` in one select, which scans (SQLite seeks the primary key only for a lone MIN or MAX); it now uses two subqueries.

### Plans, before → after

Sweep of all 132 `FROM events` / `JOIN events` statements in `src/` with `EXPLAIN QUERY PLAN` on a copy of the 2026-12-15 backup: 46 `SCAN` before, 1 after (the task-only lookup above).

| Shape | Before | After |
|---|---|---|
| `kind = ? ORDER BY seq DESC LIMIT 1` | `SCAN events` | `SEARCH events USING INDEX events_kind (kind=?)` |
| `kind = ? AND json_extract(payload, '$.auto_merge') = ?` | `SCAN events` | `SEARCH events USING INDEX events_kind (kind=?)` |
| `kind IN (...) AND ts > ? ORDER BY seq` | `SCAN events` | `SEARCH events USING INDEX events_kind (kind=?)` + temp b-tree |
| steers from `steer.created` events (corrections) | `SCAN e`; hold subquery `events_run (run_id=?)` | `SEARCH e USING INDEX events_kind`; subquery `events_run_kind (run_id=? AND kind=?)` |
| `run_id = ? AND kind = ?` | `events_run (run_id=?)` | `events_run_kind (run_id=? AND kind=?)` |
| `run_id = ? ORDER BY seq DESC LIMIT n` | `events_run` | unchanged |
| `MIN(seq), MAX(seq)` | `SCAN events USING COVERING INDEX sqlite_autoindex_events_1` | two primary-key seeks |

### Timings on the copy

Kind-only lookups: 30–58 ms warm, 850 ms on a cold first read, before; 0–2 ms after. Bounds: 20 ms → 1 ms. The migration takes about 0.5 s on that database and adds about 24 MB (235 → 259 MB). Cold reads under swap could not be measured (purging the page cache needs root); the after-plans read a few pages, so their cold cost shrinks with them.

## The slow-statement log

The daemon opens its database with `openDb(path, { onSlowStatement: log })` (src/db/db.ts). That returns a `TimedDatabase`, a `Database` subclass that times every statement: `query` and `prepare` statements' `get`/`all`/`values`/`raw`/`run` (each statement wrapped once; `query` caches), and the database's own `run`/`exec`. One at or over `SLOW_STATEMENT_MS` (500 ms) writes to `flowrynd.log`:

```
db: slow statement 1234 ms, 2 params: SELECT COUNT(*) AS n FROM events WHERE kind = ?1 AND ts > ?2
```

- Key: `db: slow statement`. Then the duration, the number of bound parameters, and the SQL text (whitespace collapsed, cut at 400 characters).
- Bound parameter values are never read: they can hold steer bodies, tokens and paths. The SQL text is what our code wrote, so bind values, never interpolate them into SQL; quoted literals in the text are code constants (event kinds, states) and make the line greppable to its call site.
- No caller frame: a `bun build --compile` binary reports frames as `/$bunfs/root/<binary>:<bundle line>` with callers inlined, so it would not name a source file.
- A sink that throws is ignored, so logging never fails a statement. A statement that throws is still timed.
- Every other `openDb` (CLI reads, doctor, bundle) passes no sink and gets a plain `Database`.

## Tests

- `test/unit/events-index-plan.test.ts`: on a migrated database with 5,000 events, each lookup shape above uses its index and never `SCAN events`, including the planner trap (`run_id = ? AND kind = ?` must use `events_run_kind`). It fails before migration 83.
- `test/unit/slow-statement.test.ts`: the line's format, a bound secret never appearing in it, every run method timed and a cached statement wrapped once, statements inside `tx`, fast statements silent, throwing statements and sinks, plain `Database` without a sink. A stub clock keeps it independent of wall-clock time.
