# Work hours: away and back on a schedule

- Status: done
- Config: `[away] work_hours`, `[away] work_days`

`flowryn away` and `flowryn back` take only a human (your terminal) or the leader, so launchd or cron cannot run them. With work hours set, the daemon does it from your own config: away outside your hours, back at their start.

```toml
[away]
work_hours = "09:00-17:00"   # HH:MM-HH:MM, local time, start before end
work_days = "mon-fri"        # day names and forward ranges, comma separated: "mon,wed-fri", "sat-sun"
```

Set both or neither. Neither is today's behaviour. One alone, an hour past 23 or a minute past 59, a start not before the end (no overnight window), an unknown day, or a backward range such as `fri-mon` is a config error. The daemon refuses to start on it, and a reload keeps the last good config.

## What it does

The daemon checks on every attention tick, and once at startup before the expiry check (`scheduleAway`, src/attention/away.ts; the calendar maths is in src/attention/work-hours.ts).

- **Work start**, once per boundary: an away that began before it ends the way `flowryn back` ends one, and so does any unattended-mode grant (`endAwayAsBack`), unless a person set the away to end later ("A longer away holds" below). The return brief is the same `composeReturnBrief`, headed "work hours began". Nobody is at a terminal to print it, so it rides your next message, like an expiry's brief. The meta key `away_schedule` holds the last boundary seen, so a work start the daemon missed while it was down is applied once on the next pass, even one that lands in the off hours after it (down Friday to Monday evening): the missed start ends the away and unattended mode first, then the schedule's away begins and its brief covers both.
- **Outside work hours**: away runs until the next work start (`by: "schedule"`), across weekends. If inactivity has already started an automatic away, the schedule takes it over and keeps its start, so a message from your phone at night no longer ends it.
- **Your own choice holds until the next boundary.** After a `flowryn back` outside work hours, nothing restarts away until the next work start. Your own away is left as it is until it expires. A short one is then followed by the schedule's, and one that ends by the next work start is ended there.
- **A longer away holds** (task an-away-set-eu). An away set by a person (by you, your chat answer or the leader on your words: any `by` but `schedule` and `auto`) whose end is after a work start is not ended there. It runs to its own `--until`, and the unattended mode that came with it keeps running too. With no `--until`, nobody chose the end, so the default (`[away] default_hours`) stops at the next work start, for `flowryn away` and `flowryn away --autonomous` alike (`defaultAwayEnd`): a plain away at 22:00 ends at 09:00, not 10:00. The schedule's own away and the automatic one still end at every work start. Nothing else shortens a live away either. A plain `flowryn away` with no `--until` (the default end) and an away that comes with an unattended-mode grant keep a later end already set, so the consent's grant (`followConsent`) keeps it too. `flowryn away --autonomous` with no `--until` takes that later end for its grant, so a new grant does not cut unattended mode short of the away. A leader's plain `flowryn away` that keeps the end also keeps whose away it is (`by`): yours still counts as yours for deadline defaults, away merges and gates. An automatic away is the exception: it ends at your next message, so its notional 7-day end is replaced. Only `flowryn back` or a new explicit `--until` moves the end earlier. (Before this, a leader running plain `flowryn away` to check the posture cut a Monday away to now + 12 h.)
- **Turned on mid-day**, nothing changes until the next boundary. Turned on outside work hours, away starts at once. Unsetting the keys clears `away_schedule`.

## Status

`flowryn fleet`, away or not, and the `away` and `back` replies carry `work_hours` ("09:00-17:00 mon-fri") and `next` ("away at 17:00", "back at Dec 14 09:00"). `back` with nothing on refuses with `not_away`, and its help names the schedule and next switch. The briefing's and `flowryn fleet`'s away line reads "Away (outside work hours) until …".

## Events

These use the existing kinds, attributed to the schedule:

- `away.started` with `by: "schedule"`, source `daemon`
- `away.ended` with `reason: "schedule"`, source `daemon`
- `autonomy.ended` with `reason: "schedule"`, source `daemon`

## Trust

- The schedule never starts unattended mode itself. At a work start it can only end things. Only your standing consent (`flowryn unattended on`, from your terminal or your chat answer; docs/notes/2026-12-08-away-brings-unattended-et.md) makes its away, like any other away, bring unattended mode for the projects you named, until that away ends. A config edit cannot give or widen that consent.
- A scheduled away is not an away you started: `schedule` is outside `USER_AWAY_BYS`. It delivers items and brings the brief, but decides nothing for you: no deadline defaults, no away merges. A leader can edit config.toml (the config-reload rule reloads the file, it does not refuse the edit), so counting the schedule as yours would let a leader grant itself those rights. To have them, run `flowryn away` yourself or answer the leader's chat question. One exception: beside any unattended-mode grant in force, the schedule's away lets the leader judge a user-kept design review or a verifier's escalated gate (docs/notes/2026-11-23-phase-gates-pass-8f.md, tasks a-work-hours-98 and while-the-user-s7).
- `away` and `back` keep their roles. There is no new verb, token or terminal bypass.

## Not built

Holidays, several windows a day, and per-project schedules.
