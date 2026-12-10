# The leader wakes on events; its timer is a heartbeat

- Status: done
- Open: not run live yet: compare leader cost per landed task with November once a week of data is in

Plan "Cost: the same work for 15-20% less", phase 1. In November the leader's loop woke on its own timer every 20-60 minutes. That is past its 5-minute prompt cache, so each wake re-read the whole 400k+ context: 1,262 such wakes cost $2,193, 68% of the leader's spend. 594 of the 1,409 wakes had 3 or fewer responses: the loop looked, found nothing, and slept. This change makes the daemon wake the leader for each event the loop polled for. The loop's own timer becomes a 2-3 hour safety heartbeat. Everything here is plain code: item kinds, a SQL batch, a forge read. No model is used.

## What wakes the leader now

A leader wake is an item whose next move is the leader's (`LEADER_ROUTE` = `act`, src/attention/items.ts). The waiter, or the daemon's rewake when the waiter is gone (src/leader/rewake.ts), pushes it. These are the events the loop polled for (`~/.flowryn/leader/loop.md` steps 2-8), and the item each one opens:

| Event | Item | Before this change |
|---|---|---|
| A branch ready to merge, or waiting on a local verify | `pr_ready`, `auto_merge_held` | already woke the leader |
| A landing the leader did not do itself (landing queue, yolo auto-merge, a merge on GitHub) | `landed` | woke only for `by: other`; daemon landings (`by: auto`) opened nothing that woke it |
| Its push (`push_after_landing`) | `landing_push_held` when held; a pushed main is followed by its CI result | held already woke it |
| A CI result on a project's main (push and scheduled runs, green or red) | `main_ci` (new) | nothing; the leader ran gh-axi each tick |
| A gate or design review opening | `gate_ready` | already woke the leader |
| An item or a worker question | every `act` and `question` item | already woke the leader |
| A plan phase starting | `phase_started` | informational, so it never woke the leader |

`phase_started` is now actionable and a relay kind (`RELAY_KINDS`): the leader reports it and dismisses it, and a turn end carries it once. `landed` opens for every landing except the leader's own merge call (`landRun` in src/lifecycle/landing.ts). A yolo merge still keeps its informational `yolo_merged` record as well.

## CI on main (src/watch/main-ci.ts)

For each project with `[projects.<id>] push_after_landing = "<remote>"`, the delivery watcher reads the checks on that remote's default branch. It runs every `QUIET_READ_POLLS` polls (5 minutes at the default `[github] poll_ms`). The watcher already polls GitHub with the same token and conditional (ETag) reads, so this adds no credential, no new host and no new service. It replaces the leader's own `gh-axi` reads. Its backoff covers this read too.

- The repository comes from `git remote get-url <remote>` in the project's checkout. A remote that is not on `[github] web_url` is skipped and logged.
- The checks are read by branch name (`/commits/<branch>/check-runs` and `/status`). The forge now reports the commit it read (`ChecksSummary.headSha`, from `head_sha` and the status's `sha`).
- A result is settled when no check is pending. Its identity is the commit plus each finished check's id and state. A scheduled run on the same commit, or a re-run, adds new check ids, so it is a new result. The same checks read again are not.
- Each new result appends `main_ci.result` and opens one `main_ci` item. The line is `CI on <project> <branch> at <sha8>: green (N)`, or `red: <names>; file a fix ship (--fixes-main) unless one is in flight`. The event names the red and green checks (`red`, `green`) and each read failure's lines, so a break on main is a correction (docs/notes/2026-11-27-phase-corrections-become-jx.md). A newer result resolves the project's older item, so red followed by green wakes the leader to say CI recovered.
- The first result ever read for a project is a baseline. It is recorded, and it wakes the leader only when red, so a daemon upgrade does not wake every leader for a green main. The last result is kept in the meta row `main_ci:<project>`.
- The item rides on the task of the project's newest landing-queue landing (no run), so a scoped leader sees only its own projects' CI. It finds that landing with `newestLanding` (src/verify/landing-push.ts), the same helper `landing_push_held` uses, so both of main's per-project items sit on the same task. Before the project's first landing the item has no task. It has no run, so a run's cleanup never resolves it.

Leader rule 9 (src/bridges/files.ts) now says a CI result wakes the leader as a `main_ci` item, instead of telling it to check CI each loop tick.

## One wake for events that arrive together

Action items already waited `[leader] action_batch_ms` (60 s) from the oldest before a wake, and worker questions waited `question_batch_ms` (30 s). Before this change, each kind was a separate push, so a question and an action item that opened in the same minute could wake the leader twice. Now, whichever batch comes due first carries the other along, due or not (`leaderPush` in src/leader/hooks.ts). The questions go first, then the oldest action items. A P0 still goes at once, alone.

- The Claude wake line is a follow-up line whenever an action item rides along. It counts questions, CI results and phase starts (`followUpWakeLine` in src/attention/router.ts), and falls back to a count when that line would pass `P0_LINE_MAX`.
- The woken turn's prompt hook adds the full lines of both woken lists, for a question wake and for a follow-up wake alike.
- What a push does not carry (more than one batch) rides the woken turn's digest and its Stop continuation, as before: the cache is warm then.
- The runaway guard is unchanged: `[leader] wake_ceiling_per_hour` turns per hour, typed rewakes included, then one `leader_wake_runaway` P0.

## The heartbeat

The new shipped leader rule 11 (src/bridges/files.ts, in `system-prompt.md`) says that Flowryn wakes the leader within about a minute of each event. The leader schedules its own wake-up only as a 2-3 hour safety heartbeat, never every 20-60 minutes. The rule went into the system prompt, not the skill: the skill is at its 6,000-character budget, and the rules there are always loaded. The user's `~/.flowryn/leader/loop.md` step 10 must say the same. That file belongs to the user and lies outside the repository.

Superseded 2026-12-03 (docs/notes/2026-12-03-the-leader-s-yg.md): at the user's word, rule 11 now says to schedule every loop wake-up at exactly `[leader] wake_seconds` (default 270 s), and the leader's pre-tool hook denies any other ScheduleWakeup delay.

The leader's settings file asks Claude for the 1-hour prompt cache on its own conversation, so a wake within the hour reads its context back from the cache. Workers ask for 5 minutes. See docs/notes/2026-12-02-the-right-cache-wy.md.

## Tests

- test/unit/leader-wakes.test.ts, "routine wakes": each event kind's item drives exactly one rewake. All the kinds opened 8 s apart over a minute give one rewake, questions first. On the waiter path, a due question batch takes the action items along. The runaway ceiling still holds for routine events. A quiet fleet (informational items only) types nothing over three hours of ticks. A daemon landing (`by: auto`) opens `landed`.
- test/unit/main-ci.test.ts: a green baseline, a red baseline, pending and none, the same result read twice, a scheduled run on the same commit, the newer result resolving the older, the scope task, a check name with a newline. The forge read by branch name names its commit, through the fake GitHub (`setBranchHead`). Projects without a push remote, or with a remote off the forge, are not read.
- Updated for the new behaviour: auto-merge (unit and integration: a yolo auto-merge now opens `landed`), m5-exit (`phase_started` is actionable), away and leader-route (the info-kind examples), gate-questions (a review summary may ride a follow-up wake), races (its informational example).
