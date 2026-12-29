# The weekly maintainability scout

- Status: done
- Open: not run live; the first scouts are filed at the weekly pass after this lands (Flowryn's corrections passes have run since 2026-11-22, so it has a week behind it)

Nothing watched code drift: the same bug class repeated across pages, duplicated helpers, files that grow every week. Once a week, each opted-in code project that landed a ship gets a scout that measures its maintainability drift, reports it, and files its top fixes as ships, the way the weekly corrections scout files checks (docs/notes/2026-11-22-phase-corrections-become-7t.md).

## When it runs

`maintainabilityPass` (`src/leader/maintainability.ts`) has no timer of its own: the upkeep loop runs it right after the weekly corrections pass, whenever that pass ran. Its week starts at the previous `corrections.pass` event. The first weekly pass ever files nothing (no week behind it; a fresh daemon whose first pass a landing kicked would otherwise scout that one landing).

A project gets a scout when:

- it is a code project (`kind = code`; notes projects are prose) and not removed;
- a ship of it landed in the week (a `run.landed` event): with nothing landed, nothing drifted;
- it opted in (`maintainability_scout`, below). One that landed a ship but did not is in the pass's `skipped` as `not opted in (flowryn project set <id> --maintainability-scout on)`; a quiet one is not listed;
- no maintainability scout of it is still open (not landed, failed, cancelled, cleaned or dropped). An open one is in the pass's `skipped`, with the reason.

### Which projects opt in

The scout and the fix PRs it files run only where a project opted in: the `maintainability_scout` setting on its projects row, off by default (`project add` leaves it off). `flowryn project set <id> --maintainability-scout on|off` changes it (one `project.updated` event with from and to), and `flowryn project list` and the `project set` reply show it.

Turning it off stops new filing: no new scout, and a scout still open then files no fix ships at delivery. It does not remove work already filed: drop a queued scout or fix ship with `flowryn drop <task|plan> --body-file -`, and `flowryn cancel` a running one.

The rule (the user, 2026-12-29): the scout runs on the security project, slidehq/signal (`appsec-signal`), and on every repository under github.com/thapr0digy (flowryn, gatekeeper, skills, portwarden and the rest); no other slidehq repository gets one. Migration 89 (`maintainability-opt-in`) set it from each project's origin remote by that rule, in the https, scp and ssh forms: on for slidehq/signal and any thapr0digy repository, off for the rest, including a project with no remote or on another owner. A project registered later starts off; turn it on with `project set` when the rule covers it.

Under autonomy `plan` the scout starts by itself; under `manual` it waits for `flowryn dispatch <project> --task <id>`, and later weeks skip that project until it reports. Each pass appends one `maintainability.pass` event (`since`, `until`, `filed`, `skipped`).

The scout is a one-phase approved plan filed by `daemon (weekly maintainability scout)`, workflow `scout` (built in, no gate). The pass and the filing are plain code; only spotting duplication and repeated patterns is the model's job.

## The brief

The phase body is a template, filled in for the project and the week:

- the ships that landed this week (at most 30 named), to read first;
- the exact tool runs: `git rev-list -1 --before=<week start> HEAD` as the base, `git diff --numstat $BASE HEAD` for growth, the largest tracked files by `wc -l`; the bounded Go lint below when the primary checkout has `go.mod`, `npx oxlint` when it has `package.json`, and `$FLOWRYN_BIN cost --project <id> --since <week start> --top 10` for the 10 costliest tasks and each one's driver ([cost](2026-12-02-flowryn-cost-53.md)). A tool that is not installed becomes a line in the report;
- what to find, each with file:line and the smallest refactor: duplication (and the existing function to fold into), the 10 largest or most complex functions and files with their weekly growth, dead or unused code, repeated bug patterns, needless options or config;
- the report: `## Short answer`, `## Measures`, `## Fixes to ship` (at most 10, most valuable first), `## Not filed`. Change no code.

### The Go lint cannot swap the Mac

At 01:00 on 2026-12-21 the Mac swapped at 82 MB/s (load 42 on 16 cores): a drift scout's `golangci-lint run ... ./...` held 5.2 GB beside a worker's 2.8 GB lint and the 12 GB Docker VM, on a 24 GB Mac. The brief named no memory cap, linted every package (`./...` loads the whole package graph, and the heap is that graph) and never waited for another lint, while about 15 scouts start together on the weekly timer, up to 4 at once. So the brief's Go run is now:

```
GO_PKGS=$(git diff --name-only --diff-filter=d $BASE HEAD -- '*.go' | grep -Ev '(^|/)(testdata|vendor|[._][^/]*)/' | grep -Ev "^(\.git$(git ls-files '*/go.mod' | sed 's|/go.mod$||;s/^/|/' | tr -d '\n'))/" | xargs -n1 dirname | sort -u | sed 's|^|./|')
GOMEMLIMIT=2560MiB /usr/bin/lockf -k "$FLOWRYN_LOCK_DIR/golangci-lint.lock" golangci-lint run --new-from-rev=$BASE --enable dupl,gocognit,unused ${GO_PKGS:?no changed Go packages}
```

- Only the packages this week's changes touched; with no changed `.go` file the scout skips the Go lint. An empty or unset `$GO_PKGS` (a shell call apart from the one that set it) stops the line before golangci-lint starts, because with no packages golangci-lint would lint `./...`. The `testdata`, `vendor` and dot or underscore directories that Go's own package patterns skip are left out, since a named one (often deliberately broken fixtures) fails the whole lint; so is any directory under a nested module (its own tracked `go.mod`), which golangci-lint rejects as outside the main module. That pattern always holds `.git` (no tracked path starts with it), so with no nested module it is never an empty group, which a Claude worker's grep (ugrep) refuses.
- `GOMEMLIMIT=2560MiB`, as slidehq/signal #479 runs its workers' lints. Lowering `--concurrency` does not lower the heap (#479 measured it).
- One machine-wide kernel lock, held until the lint exits, so no two scouts' lints overlap; a dead holder's lock is dropped by the kernel. slidehq/signal #498 measured the same lock: two unlocked runs peaked at 4.3 GB and swapped 30 GB, two locked runs peaked at 2.9 GB and both finished sooner.
- The scout runs the line with the Bash tool's longest timeout, or in the background and waits for it, because the queue for the lock is not a time failure.
- Run once: a memory or time failure is a line in the report, never a retry.

`$FLOWRYN_LOCK_DIR` is `<state_dir>/locks` (`stateFiles(...).locks`, `src/config/paths.ts`): the launcher makes it and adds it to every run's writable paths (both its path and its real path), because none of a run's other writable paths (spool, report and temp directories) is shared between runs. Its files hold nothing and are trusted for nothing: a foreign holder only delays a lint.

Each fix is an entry:

```
### <the fix, one line>
Kind: pattern | duplication | dead code | complexity | option
Where: path/to/file.ts:120, path/to/other.ts:88
<what is wrong, the existing code to fold into, and the smallest refactor>
```

## Fixes become ships

At delivery (`deliver --report`), `fileFixes` reads the entries of a maintainability scout's report:

- An entry is refused with its reason when it has no title, a Kind not in the list, no `file:line` on its Where: line, or no words beyond those lines.
- Every other entry is refused as `not opted in (…)` when the project's `maintainability_scout` is off at delivery; the fixes stay in the report.
- The valid ones are ranked by kind (pattern, duplication, dead code, complexity, option), then by the report's order. A repeated bug pattern ranks first: it is a bug waiting in each sibling.
- An entry an open task of the project covers is skipped: the task was filed for the same kind and first file (each filed fix's body ends with a `Maintainability fix: <kind> in <file>` line), or its title shares the content words the corrections scout uses to match a class (`wordsOverlap`). A later entry for the same fix in one report is skipped too. A task that landed, stopped or was dropped covers nothing.
- The first 3 (`MAINTAINABILITY_MAX_SHIPS`) become one approved plan, `Maintainability fixes from <scout>`, filed by `maintainability scout (<scout>)`: independent phases (`after: []`) on the `fix` workflow. The rest are refused with "kept in the report".

The `maintainability.fixes_filed` event records the plan, the ships and each refusal. The report-ready item adds "N fixes filed as ships (p<N>), M refused: <title>: <reason> · …", as the corrections scout's does.

## Shared with the corrections scout

From `src/leader/corrections.ts`: `openScout` (now takes the filer), `TASK_ENDED`, `wordsOverlap` (split out of `sameClass`), `section` and `sectionEntries` (the report parser), and `filedNote`, which now takes the noun (`check` or `fix`).

## Tests

- `test/unit/maintainability.test.ts`: one scout per code project that landed a ship, with its brief (the landed ships, the git runs, golangci-lint only with `go.mod`, capped at 2560 MiB, under the lock, on the changed packages and never `./...`); notes, quiet and removed projects passed over; a project not opted in that landed a ship skipped with the reason (a quiet one unlisted), filed once it opts in; an open scout skipped with the reason, the next filed once it reports; the first pass ever files nothing. Filing: ranking by kind, the cap, each refusal reason, duplicates of open tasks (same words, or the same kind and file a week later) and within one report, an ended or dropped task covering nothing, a project opted out while its scout was open filing none, no section files nothing.
- `test/unit/db.test.ts`: migration 89 turns the setting on for slidehq/signal and thapr0digy remotes in each stored form, off for the rest (another slidehq repository, another host or owner, no remote) and for a project added after it.
- `test/integration/cli.test.ts`: `project add` shows it off, `project set --maintainability-scout on|off` changes it with a `project.updated` event, `project list` shows it, a value other than on or off is refused.
- `test/unit/upkeep.test.ts`: on the corrections pass's weekly timer, one scout per project that landed a ship, never twice in the week.
- `test/integration/corrections.test.ts`: through a real daemon, the scout starts as workflow `scout`, its top fix becomes a `fix` ship, a bad entry is refused, and the report-ready item says so.
