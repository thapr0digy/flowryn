# Signal fixes

- Status: partial
- Open: Signal's S1 route (`GET /api/v1/decide/fixes`) is not on Signal's main yet, so no read or filing has run against a real Signal; Signal's `updateName` lacks Maven's colon, so a Maven fix's body line shows Fix ready only once S1 widens it
- Config: `[signal_fixes] url`, `[signal_fixes] daily_cap`, `[signal_fixes] min_severity`, `[signal_fixes] skip_projects`

Flowryn reads Signal's list of fixable dependency vulnerabilities and files a fix ship per repository by itself (design: docs/notes/2026-12-28-signal-s-fixable-yy.md). Phase 2 built the read, phase 3 (file-one-fix-g6) the rule, the ledger, filing, the brief, the delivery check and the outside and stuck items.

## Setup

1. In Signal, a Signal admin creates the service account `flowryn-fixes`: team security, ceiling viewer, scope `items:read` only, its address list this Mac's address as Signal sees it (a /32), and a key for 90 days (it starts `sigsvc_`).
2. In your own terminal: `flowryn signal key set`, then paste the key. It is read with echo off, never from argv or a pipe, and written to `<state_dir>/secrets/signal-key` (folder 0700, file 0600).
3. In `~/.flowryn/config.toml`, start with nothing filed:

```toml
[signal_fixes]
url = "https://signal.example.com"   # https, or http to 127.0.0.1, [::1] or localhost
daily_cap = 0                        # 0..20 ships in any 24 hours (default 3); 0 reads and previews, files nothing
min_severity = "high"                # low | medium | high | critical (default high: Critical and High)
skip_projects = ["notes"]            # project ids never given an automatic fix (default none)
```

4. Within the hour, `flowryn signal fixes` shows the read and what the next pass would file (`next_pass`).
5. Then remove `daily_cap` (the default is 3) or set the cap wanted; filing starts at the next read.

No `url` turns the feature off (the other keys are still checked). Unknown keys are refused, so a key value pasted into the config by mistake fails the load.

## The rule

After each good read (at most hourly), `pickShips` (`src/leader/signal-fixes.ts`, pure) takes the checked rows in Signal's order. A row is skipped, counted by reason, at the first of:

1. `below_severity`: under `min_severity`;
2. `fix_pr`: any open fix PR (Dependabot's, Renovate's, anyone's);
3. `too_new`: first seen under 24 hours ago, so Dependabot, where it is on, opens its PR first;
4. outside, by repository: `no_project` (no registered project's `repo_url` is this owner/name, in any case, `https://` or `git@` form), `local_only` (only local-only projects), `skipped` (only projects in `skip_projects`), `pulls_unread` (the row's `pulls_read` is false: Signal could not tell whether a fix PR exists). Flowryn never registers a project;
5. `filed`: the ledger holds this package at this target version (a cancelled or failed ship is not retried for the same version; dispatch by hand for that);
6. `open_ship`: the project has a Signal-fix task not yet ended (one at a time per repository, so two upgrades never fight over a lockfile);
7. `behind_ship`: the project's ship this pass is full or is a major;
8. `over_cap`: the ship would pass `daily_cap` ships filed in the last 24 hours (rolling).

Rows of one package in one repository (one per finding) merge into one upgrade to the highest of their lowest safe versions, from the lowest version in use. The merged upgrade is major when any of its rows is major or of unknown distance, or when that lowest version's major number differs from the target's (two release lines in one lockfile). A project's patch and minor upgrades make one ship (at most 5 packages); with none left, its first major (or unknown-distance) upgrade goes alone. A major is never batched.

## Filing

Each ship is an approved one-phase plan filed by `daemon (signal fixes)` on the fix workflow (`fixWorkflow`, as a flaky-test fix), with one `signal_fixes` ledger row per package and a `signal_fix.filed` event, in one transaction (`src/signal/fixes.ts`). The scheduler grants it like any approved phase: capacity, host checks, pools and `flowryn approve` outside yolo projects apply unchanged. A ship that fails to file is logged and tried at the next read.

The title is `Upgrade <package> to <version> in <owner/repo>`, or `Upgrade <n> vulnerable packages in <owner/repo>`. The brief (`fixBrief`) is a template over checked fields only: a fenced data block per package (ecosystem, from, to, patch-or-minor or major, severity, files, advisory ids, the Signal group link `<url>/decide/groups/<group>`), each advisory linked by Flowryn (GitHub's page for a GHSA id, OSV's for the rest), one fixed upgrade hint per ecosystem, the major-upgrade instruction where it applies, and the exact PR body lines. No advisory text, summary or title from Signal reaches it.

## The PR body lines

A Signal fix's PR body must hold, each alone on its own line, ``Updates `<package>` from <from> to <to>`` per package, with nothing after the version and no "in the /dir directory" phrase: Signal's hourly dependency round parses that line (its `bodyUpdates`, whatever the author) and shows Fix ready, and the next read then sees `fix_pr` set. A major ship's body starts with `Major upgrade: <package> <from> to <to>`. The worker's delivery lines name them (`deliveryLines`), and `deliver --pr` refuses an open PR whose body lacks one (`delivery_refused`, with `gh-axi pr edit <n> --body-file <file>`); no divergence, since it is a fixable worker mistake. The lines come from the task's ledger rows (`src/signal/body-lines.ts`), so any other task owes none.

## Items

- `signal_outside` (P1, informational; no task, so a scoped leader sees the neutral line): the repositories with rows Flowryn files nothing for, each with its reason.
- `signal_fix_stuck` (P1, actionable, carrying the merged ship's task, so only its scope sees it): a ship merged over 48 hours ago whose package Signal still lists at the same target version with no fix PR (and `pulls_read` true). No second ship is filed for it; a raised target is a new upgrade, filed, with no item. A ship whose rows have `pulls_read` false keeps its item as it is.

Both open once per fact. Each item opens with its own `signal_fix.listed` event (kind, task, the SHA-256 of the sorted list); after a good read, an unchanged list opens nothing, whatever the newest item's state (one you dismissed stays dismissed); a changed list opens a new item and resolves an open one as `replaced`; an empty list appends one `signal_fix.cleared` event and resolves an open item, and the same list coming back opens a new one. A line is never rewritten.

Events: `signal_fix.filed`, `signal_fix.listed`, `signal_fix.cleared`, beside phase 2's `signal_fix.pass` and `signal_fix.key`.

## Verbs

- `flowryn signal key set` / `flowryn signal key clear`: your own terminal only (stdin and stdout a terminal, no token). They run in the CLI process; the key never crosses the daemon's socket. A key typed after the verb by mistake is refused, and the error does not repeat it.
- `flowryn signal key show`: your own terminal only (role `human`, no leader scope). The key as `sigsvc_…` plus its last four letters, the day it was set (the file's mtime), days left of the assumed 90, and whether Signal refused it.
- `flowryn signal fixes [--json]`: leader, reader and you. The state, the URL, the key's state in words (`set`, `refused by Signal: …`, `unreadable: …`, `set 82 days ago (Signal keys last 90): …` from day 80), the last pass (outcome, failures in a row, why), the next read (a time, or `none until …` while the key is unreadable or refused), and the last read: rows, `bad_shape` counts by field, Signal's `total`, pages, `pulls_unread` (how many repositories have a row with `pulls_read` false), truncation. In a row whose repository's pull requests were not all read, `fix_pr` says `pulls_unread`, never `-`: that repository counts as outside, and nothing is filed for it. `next_pass` runs the rule over the last read without filing: `daily_cap`, `cap_left` (ships the cap still allows in the rolling 24 hours), `would_file` and `over_cap` (each ship's project, repo, packages as `<name> <from> -> <to>`, and whether it is major), `skipped` (counts by reason), `outside` (`<repo> (<reason>)`) and `stuck` (`<task> (<project>): <package> <version>, …`); before the first good read it says `none yet: no good read`, never "nothing to file". Rows show repo, package, ecosystem, from, to, distance, severity, advisories, fix PR, first seen and `next` (`file`, or the row's skip reason). The state says `on`, or `on (daily_cap 0: read and previewed, nothing is filed)`. A scoped leader (`scope: list`) sees only rows, ships, skips and outside entries whose repo belongs to a project in its scope, stuck ships of its scope's projects, and the rest as one count (`not_shown: N rows not shown`), with no repository, package or reason.

## The read

The upkeep loop (`src/upkeep/upkeep.ts`, after the cost pass) calls `SignalWatch.pass` (`src/signal/watch.ts`); it sends a request at most once an hour (Signal's dependency rescan; `READ_INTERVAL_MS`), or later when a 429 asked for longer. A key file written again or a changed `url` reads at once.

`src/signal/client.ts` sends `GET <url>/api/v1/decide/fixes?limit=200[&cursor=…]` with `Authorization: Bearer <key>`: 15 s per page, at most 2 MiB a page (read in chunks and cut, never buffered whole), at most 10 pages (past that it keeps what it read, marked truncated). `redirect: "manual"`: any 3xx is a failed read, so the key never follows to another host. The daemon's stop aborts a read in flight.

Wire contract assumed (Signal's S1 route, not landed): a page is `{"items": [...], "next_cursor"?: "1.<base64url>", "total"?: n}`. Each row is checked field by field (`src/leader/signal-fixes.ts` `validRow`) against fixed patterns, since its text comes from the repositories themselves; every field must be present: `finding` (`finding:<digits>`), `group` (16 hex), `repo` (`owner/name`), `ecosystem` (OSV's names: npm, Go, PyPI, Maven, NuGet, RubyGems, crates.io, Packagist, Pub, Hex, GitHub Actions), `package`, `versions[]` (1 to 20, each at most 64 characters: SemVer, Go pseudo-versions, Maven `.Final`, RubyGems `.rc1`, PyPI `rc1` and `.post1`), `min_safe` (the same), `distance` (patch, minor, major, unknown), `manifest_paths[]` (relative; the first 20 that match are kept), `advisories[]` (GHSA, CVE, GO, PYSEC, RUSTSEC ids; the first 10 that match are kept), `severity`, `due` (RFC 3339 or null), `first_seen`, `fix_pr` (`{number, opened}` or null), `pulls_read` (a boolean: false when Signal did not read all of the repository's open pull requests, so a null `fix_pr` is "cannot tell"), `security_updates` (on, off, unknown). A row with any bad field is dropped and counted under that field's name; its value is never logged or shown. An advisory id or manifest path that does not match is only left out of its list and counted (`advisories_more`, `manifest_paths_more`).

## State, items, events

Phase 3's migration adds the ledger, `signal_fixes`: one row per package a filed ship upgrades (project, `fix_key` = lower-case owner/repo, ecosystem and package; the package, from and to versions, advisory ids, severity, major, Signal group, task, filed time), unique on `fix_key` and `to_version`. Rows are kept: a dropped task's row is the "do not file this version again" record. The read itself lives in `meta` (`signal_last_read`: the checked rows; `signal_last_pass`: outcome, failures in a row, retry time, and what the request used: the key's fingerprint, its file's mtime and the url; `signal_key_refused`: the same three for the refused request, and the status; `signal_key_problem`: the current problem, and the refusal and the old key an item last opened for). A fingerprint is the first 8 hex of the key's SHA-256; Flowryn stores and logs nothing else of the key.

One `signal_key` item (P1, actionable; a plain global kind, so every leader sees it) at a time, for the first of:

- `unreadable`: no key, or a key file refused (not 0600, a symlink, not a regular file, another owner, the wrong shape); the line names the fix (`chmod 600 <path>`, `flowryn signal key set`). No request is sent.
- `refused`: Signal answered 401 or 403. No request is sent again until the key file is written again (its mtime changes, so the same key set again counts, for a cause fixed in Signal) or `[signal_fixes] url` changes; then the next pass reads at once. Refused again, it is a new item.
- `failing`: 6 failed reads in a row (network, 5xx, redirect, bad JSON, over 2 MiB). A 429 is not a failure.
- `expiring`: the key file was written 80 or more days ago.

The same problem never opens a second item, and one you dismissed stays dismissed while it lasts. A dismissed `refused` (the same refusal) or `expiring` (the same key) item also stays dismissed when another problem came and went in between; one that was only superseded opens again. When the problem goes, the item resolves with what ended it (`the key file is readable again`, `Signal read again`, ...).

Events: `signal_fix.pass` (counts only: outcome, rows, bad_shape, total, pages, pulls_unread, truncated, or the failure's why) once per request; `signal_fix.key` (`{state: refused, status}`, `{state: replaced}` (the key file or url changed after a refusal), `{problem: <reason>}` when an item opens, `{problem: null, was}` when it resolves).

## Security

- The key file is read with `O_NOFOLLOW` after an `lstat`, and refused unless a regular file the daemon's user owns, mode 0600, at most 128 bytes, matching `^sigsvc_[a-z2-7]{52}\n?$`. No refusal, log line, event, item or reply holds its text (the unit and integration tests search for it).
- Toolkit rule `signal-key` (`src/policy/toolkit.ts`, for workers and leaders): a shell line or file tool that reaches the secrets folder is refused, pointing at `flowryn signal fixes`: by name (absolute, `~`, `$HOME`, or relative after a `cd`), through a link, by a glob that matches it, or by a recursive search (`rg`, `grep -r`, `find`, `fd`, Grep, Glob) from a folder above it, the state folder and your home included; the refusal names the path that reached it. It uses the scope-paths rule's checks. A glob above the folder that matches something else (`cat ~/.flowryn/*.toml`) passes, and so do an `rg` that reads a pipe and one that names its files. Limits: a `**`, or a glob over more than 4,096 entries, is judged by its starting folder, and a recursive copy or archive (`cp -R`, `tar`) of a folder above is not recognised by the hook; for Claude the settings below still deny the read.
- Every agent's Claude settings deny `Read(<state_dir>/secrets/**)` (`src/policy/static.ts`), which Claude applies to its file tools and to the Bash sandbox's reads.

## Tests

- `test/unit/signal-key.test.ts`: the file's checks, round trip, echo-off line editing.
- `test/unit/signal-fixes-shape.test.ts`: every field pattern, accepted and refused shapes, the config.
- `test/unit/signal-watch.test.ts`: paging, the 10-page bound, the 2 MiB bound, redirects, 401/403 and what resumes after one, the next read shown, 429, 6 failures, 80 days, dismissal, the key search.
- `test/integration/signal-fixes.test.ts`: the real daemon against `test/helpers/fake-signal.ts`; `signal key set` in a pty; a key given on the command line; a read files one approved plan per eligible repository and the next files nothing.
- `test/unit/signal-fixes-rule.test.ts`: each skip reason alone, the batch, a major alone, the merge of one package's rows, the rolling cap in Signal's order, a cap of 0, the stuck ship and a raised target, version order.
- `test/unit/signal-fixes-brief.test.ts`: the body lines against a copy of Signal's `bodyUpdates` (vite, a Maven name, a `+incompatible` Go version), whole-line matching, the brief's fields, a crafted row dropped before any brief.
- `test/unit/signal-fixes-filing.test.ts`: plans, ledger rows and events through the watch's pass; the preview at a cap of 0; the outside and stuck items once per fact.
- `test/integration/delivery.test.ts`: a Signal fix's PR without its body line is refused with the edit, and accepted once fixed.
- `test/unit/toolkit.test.ts` `rule: signal-key`, and one deny through the real hook in `test/integration/toolkit.test.ts`.
