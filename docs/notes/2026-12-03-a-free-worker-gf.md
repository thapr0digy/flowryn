# Parked work beside free worker slots

- Status: done
- Open: not yet seen live; per-project worker limits and usage-limit pauses still count as free slots; a pull request or CI run cannot yet be a checked resume condition

On 2026-12-03 the leader cancelled three ships to stop the Mac swapping. The memory fix landed, but the tasks stayed parked for five hours while four of six worker slots sat free: the leader's loop looks at ready work, and parked tasks are never ready. Now the daemon tells the leader.

The first version (same day) was too eager: it listed every task the leader had ever cancelled, 46 that evening, all of them stops ("by leader", "folded into …", "PR closed by the user"), and raised the same list three times in twenty minutes as each freed slot raised the free count (2, 3, 4). Task the-free-slot-y4 narrowed it to pauses that are ready, and to news only.

## The item

`parked_idle` (P1, actionable, route `act`, so it wakes the leader; a P2 never would). One item, with no task or run id, lists every task the leader paused that is ready to resume. A **pause** is a park with a resume condition (`--until`, below):

- **cancelled by the leader**: a queued task with a `parked` backlog hold whose latest run was cancelled, where that run's newest cancel operation was requested by `leader`, and whose hold reason starts with the resume note;
- **held by the leader**: a task whose latest run is held (`flowryn hold`), whose newest `run.held` event says `by: leader`, and whose `held_reason` starts with the resume note.

A leader cancel or hold with no `--until` is a **stop** and is never listed; its reply says so (`no --until: a stop, …`). Your own cancels and holds, the daemon's (a landing batch), and holds for a decision, a watch or a failed run are left out.

A pause is **ready** when nothing still holds it: no backlog blocker that has not landed (a fired watch, a PR merge or a scout's report, counts as landed), no open decision on its task, and, when its note's first word is `task:<id>`, that task has landed or been dropped (it can no longer happen, so the leader decides). A note in words cannot be checked, so it counts; the item quotes it and the leader judges it once.

A task counts only once it has been parked as long as the scheduler's `wait_alert_ms` (default 30 minutes), so a cancel just made is not news. Entries are newest first. Each carries its age, its reason (led by the note), and the command that brings it back: `flowryn resume <id>` while the cancelled run's worktree stands, `flowryn dispatch <project> --task <id>` once it is gone, `flowryn release <id> --body-file -` for a hold (with no body once its `task:<id>` has landed: docs/notes/2026-12-26-a-held-or-jk.md).

Example line: `1 parked task(s) ready to resume while 4 of 6 worker slots are free: [t1] Cart API (cancelled 5h ago: cancelled: resume when: task:fix-mem-ab · by leader) → flowryn resume t1`

A held task whose PR checks read red adds `; PR checks red at <head>: <checks>` after its reason: they raise no item while it is held (docs/notes/2026-12-10-a-held-task-bz.md).

## When it opens and closes

The scheduler runs the rule (`src/attention/parked-work.ts`, `resumableParks` then `syncParkedWork`) as its own step after the capacity alert, each pass. Free slots are the `[capacity] worker` cap less the live worker leases (runs and jobs), and count as none while the host check holds grants. The host is sampled, on the grant's cache, only when a pause is ready.

- **Nothing ready**: an open item closes (`nothing ready to resume`) and a `parked.idle_cleared` event clears the memory, so the same tasks ready again later are news.
- **News**: a new item opens only when a ready pause is not in the last report (a task resumed and paused again is a new pause, even if its old one was reported), a slot is free, and the last raise is at least `wait_alert_ms` old (the quiet window). It lists every ready task and replaces an open item (`more parked work ready to resume`, with a `parked.idle_cleared`). Tasks that become ready inside the quiet window wait for it to end and are raised together.
- **Nothing else raises it**: an unchanged set, a set that only shrank (the open item stays: something is still ready), more free slots, or a full pool. Dismissing it quiets it until a pause not yet reported is ready, or the set empties and fills again.

The memory is the newest `parked.idle` event (`{ tasks, pauses, free, cap }`; `pauses` holds `<task>@<paused at>` and is what news compares; `tasks` and `free` are for the reader only); no table or migration.

A scoped leader sees the item through the existing redaction of task-less items, so no other scope's titles show.

## Resume notes: `--until <text>`

`flowryn cancel <task> --until "<text>"` and `flowryn hold <task> --until "<text>"` take a short resume condition (one line, at most 100 characters). It leads the reason as `resume when: <text> · <reason>`, so a line cut for width (a cancel's 150-character backlog hold, the item's 160, `flowryn show`'s 200) cuts the reason, never the condition, and the stored reason itself stays whole; so it shows wherever the reason does: the backlog hold for a cancel (fleet's waits cell, the board, `flowryn show`), `held_reason` for a hold (`flowryn show`, the briefing), and the item. tasks-axi's own `--until` was not used: it is a date that lifts the hold by itself, an auto-resume. A separate column was not worth a migration: the note is read back from the front of the reason (`resumeNoteOf`, `src/lifecycle/hold.ts`), and only its first word is ever parsed.

A note whose first word is `task:<id>` is checked: the pause is ready once that task lands. `cancel` and `hold` refuse an id Flowryn does not know (`bad_args`, `no such task`), so a typo cannot park a task for good. Anything else is words. `pr:<n>` and `report:<task>`, the other `dispatch --after` forms, are not checked yet: they need a watch per park.

## Fleet's next step

A cancelled task's `next` in fleet, show and the board said `unhold`, which starts no worker. It now names the same command the item gives (`cancelledResume` in `src/lifecycle/queue-view.ts`). A failed run's park still says `unhold`.

## Tests

`test/unit/capacity-alert.test.ts` (the set, stops never listed, blockers, open decisions and `task:` conditions, a dropped condition task, its dedupe, dismissal, more free slots never re-raising, the quiet window, a shrinking and an emptied set, a full pool and a failing host check, the resume command; the over-eager cases fail on the first version), `test/unit/queue-view.test.ts` (next step), `test/unit/hold.test.ts` (the resume note, reading it back, the `task:` check, the stop hint), `test/integration/queued.test.ts` (`show` on a cancelled task with its resume note).
