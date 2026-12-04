# Parked work beside free worker slots

- Status: done
- Open: not yet seen live; per-project worker limits and usage-limit pauses still count as free slots

On 2026-12-03 the leader cancelled three ships to stop the Mac swapping. The memory fix landed, but the tasks stayed parked for five hours while four of six worker slots sat free: the leader's loop looks at ready work, and parked tasks are never ready. Now the daemon tells the leader.

## The item

`parked_idle` (P1, actionable, route `act`, so it wakes the leader; a P2 never would). One item, with no task or run id, lists every task the leader parked:

- **cancelled by the leader**: a queued task with a `parked` backlog hold whose latest run was cancelled, where that run's newest cancel operation was requested by `leader`;
- **held by the leader**: a task whose latest run is held (`flowryn hold`) and whose newest `run.held` event says `by: leader`.

Your own cancels and holds, the daemon's (a landing batch), and holds for a decision, a watch or a failed run are left out. A task counts only once it has been parked as long as the scheduler's `wait_alert_ms` (default 30 minutes), so a cancel just made is not news. There is no staleness cut: Flowryn has no staleness notion for parked work, so all are listed, newest first, oldest last. Each entry carries its age, its reason, and the command that brings it back: `flowryn resume <id>` while the cancelled run's worktree stands, `flowryn dispatch <project> --task <id>` once it is gone, `flowryn release <id> --body-file -` for a hold.

Example line: `2 parked task(s) while 4 of 6 worker slots are free: [t1] Cart API (cancelled 5h ago: cancelled: resume when: memory fix lands · by leader) → flowryn resume t1; …`

## When it opens and closes

The scheduler runs the rule (`src/attention/parked-work.ts`) as its own step after the capacity alert, each pass. Free slots are the `[capacity] worker` cap less the live worker leases (runs and jobs), and count as none while the host check holds grants. The host is sampled, on the grant's cache, only when there is parked work to report.

- An open item closes when the parked set changes (`parked set changed`) or empties (`nothing parked`), with a `parked.idle_cleared` event.
- A new item opens when none is open, something is parked, a slot is free, and the set differs from the last `parked.idle` event's, or more slots are free than it reported.

- A set that changed (or emptied) with nothing opened, say while the pool is full or after a dismissal, appends `parked.idle_cleared` with no item, so the same tasks parked again later are news again.

So it is raised once per change in the set; dismissing it quiets it until the set changes or more slots free up than it said. A pool that fills closes nothing: the work is still parked. The memory is the newest `parked.idle` event (`{ tasks, free, cap }`); no table or migration.

A scoped leader sees the item through the existing redaction of task-less items, so no other scope's titles show.

## Resume notes: `--until <text>`

`flowryn cancel <task> --until "<text>"` and `flowryn hold <task> --until "<text>"` take a short resume condition (one line, at most 100 characters). It leads the reason as `resume when: <text> · <reason>`, so a line cut for width (a cancel's 150-character backlog hold, the item's 160, `flowryn show`'s 200) cuts the reason, never the condition, and the stored reason itself stays whole; so it shows wherever the reason does: the backlog hold for a cancel (fleet's waits cell, the board, `flowryn show`), `held_reason` for a hold (`flowryn show`, the briefing), and the item. tasks-axi's own `--until` was not used: it is a date that lifts the hold by itself, an auto-resume. A separate column was not worth a migration for text nobody parses.

## Fleet's next step

A cancelled task's `next` in fleet, show and the board said `unhold`, which starts no worker. It now names the same command the item gives (`cancelledResume` in `src/lifecycle/queue-view.ts`). A failed run's park still says `unhold`.

## Tests

`test/unit/capacity-alert.test.ts` (the set, its dedupe, dismissal, the free-slot rise, a full pool and a failing host check, the resume command), `test/unit/queue-view.test.ts` (next step), `test/unit/hold.test.ts` (the resume note), `test/integration/queued.test.ts` (`show` on a cancelled task with its resume note).
