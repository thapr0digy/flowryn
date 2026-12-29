# A ship that fixes main is granted first

- Status: done

A fix for main used to wait like any other run. On 2026-12-26 a `dispatch --fixes-main` ship whose fix would release four PRs held on a shared failure waited over 20 minutes for a research slot, while plan phases dispatched after it were granted first. Raising the research cap only fed the newer phases.

## Grant order

`grantOrder` (src/sched/scheduler.ts) now ranks in five tiers:

1. A run whose task fixes main, oldest first.
2. A run waiting past `[waits] capacity_min` (10 min by default), oldest first, so newer short work cannot starve a long workflow's early stage. A scout's stage on a research slot never enters this tier.
3. The rest, drain before fill: fewest stages left, then project priority, then age.
4. A scout's stage on a research slot (`slotPool`) waiting past the same deadline, oldest first.
5. The other scouts' stages on a research slot, drain before fill as in tier 3.

Tiers 4 and 5 came on 2026-12-29: 44 review scouts queued in the research pool starved every Signal design stage for hours, because a one-stage scout always had fewer stages left than a ship's design stage. Now a ship's research stage (a design stage) is granted a research slot before any scout whose task does not fix main. Overdue scouts rank after ships too, because a long queue passes the 10 min deadline together, and would then starve newer design stages again. They still go before newer scouts, so scouts keep their order among themselves and a low-priority project's scout is not starved by a high-priority project's new ones. The cost is that a steady flow of design stages can hold scouts back. A worker-pool stage, a scout's included, ranks as before, so the worker pool's order is unchanged.

A task fixes main when either is true:

- the leader filed it with `dispatch --fixes-main` (its `main.fix_filed` event), or
- it is linked as the fix of an open shared failure (`flowryn shared-failure link`). Once that failure is fixed, the link no longer ranks the task.

`mainFixTasks` reads both once per grant pass, and `grantCandidate` sets `fixesMain` on each waiting run. The scheduler and `flowryn capacity` build their candidates with the same function, so the capacity view lists in grant order, fixes for main first. A fix still needs a free slot in its pool: one that cannot be granted is skipped, as before.

Only the leader's dispatch and the shared-failure link write either source. A worker cannot mark its own task as a fix for main. Nothing new is stored, so this needs no migration and no event.

## Tests

`test/unit/capacity-view-order.test.ts` checks that a fix for main comes before an overdue run and before a stage closer to shipping. It also checks that a linked shared-failure fix ranks as one, that the oldest of several fixes goes first, and that a fixed failure's link does not rank. It checks too that a ship's waiting design stage comes before older scouts, overdue ones included, that scouts keep their order among themselves, that an overdue scout of a low-priority project comes before a new scout of a high-priority one, and that worker-pool stages keep their order beside overdue scouts, an overdue build still first.
