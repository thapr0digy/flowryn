# Signal's fixable vulnerabilities become Flowryn fix PRs by themselves

- Status: partial
- Open: phase 2 is built (docs/notes/2026-12-29-signal-s-fixable-yy.md says how it works); phase 3 is not, and is the rest of the approved design below (gate g4131, 2026-12-28; plan p703); the Signal read (phase S1) and the optional Developer access empty-state fix are appsec-signal tasks the leader files; S1 waits for Signal's service accounts (service-accounts-api-ds) to land

The user, looking at Signal's Decide group "Upgrade vite to 8.3.7 or later in 12 repositories" (Critical,
a fix ready in only 4 of 12 repositories, each a Dependabot PR quiet 12 days), asked for fixes to be sent
by themselves. This note is the build spec the review approved. Later phases build from it and edit this
file as they land (add a `Config:` line once the keys exist, move Status to `partial`, then `done`).
Changed in the review of this note, after the approval: a refused key is not retried until its file or the url changes; `pulls_read` is
a fact of each row instead of the whole answer; the row checks cover every field and accept every listed
ecosystem's ordinary values; the stuck item compares the target version; going live starts with
`daily_cap = 0`, and phase 2's preview shows only the rows read; the last pass and the last read are kept in
`meta`, so a daemon restart neither loses the preview nor brings the next read forward; Signal must read a Maven package name in
a PR body; a scoped leader sees only its own scope's rows, and the rest as a count; no leader, reader or worker may reach the key file;
an item someone closed is not opened again for the same fact.

## Phases

| Phase | Project | Workflow | What it proves |
|---|---|---|---|
| S1. `GET /api/v1/decide/fixes` under `items:read`, with `pulls_read` on each row; a Fix ready test case for a Flowryn-made body, a Maven name included | appsec-signal (after service-accounts-api-ds lands) | signal | route-table scope test, `TestDecideFixes*`, a new `TestUpdatesParsesBotTitlesAndBodies` case |
| 2. Key file and `flowryn signal` verbs, the Signal client, the hourly read, key items, toolkit rule, `flowryn signal fixes` with the count of rows read (read only, nothing filed) | flowryn (plan p703) | fix | fake-Signal integration test; the key in no log, event or item; a worker's and a leader's read denied through the real hook |
| 3. Rule, the full preview in `flowryn signal fixes`, ledger, filing, brief, the delivery body-line check, the outside and stuck items | flowryn (plan p703) | fix | each skip reason alone; crafted rows dropped; deliver refuses, then accepts |

**Going live** (the user's, after S1 and phase 3): a Signal admin creates service account `flowryn-fixes`
(team security, ceiling viewer, scope `items:read` only, CIDR this Mac's address as Signal sees it, 90
days); `flowryn signal key set`; add `[signal_fixes]` with `url = "…"` and `daily_cap = 0`, so nothing is
filed; after the first pass (within an hour) check `flowryn signal fixes`; then remove `daily_cap` (the
default is 3) or set the cap wanted, and filing starts at the next pass.

**The empty person list on Signal's Developer access.** Not needed for this feature: a person's developer
token is the wrong credential for automation, and developer tokens are not accepted on `/api/v1`. Signal's
`devPeople` (`cmd/signal/devaccess.go`) lists only people on Settings teams and reviewers, so with no team
members the issue form shows an empty list with no reason; a separate small Signal fix (an empty-state line
saying why, linking Settings teams) is recommended.

No model decides anything here: a version comparison, regular expressions, a table lookup and a template.
The only model is the worker that makes the upgrade, as for every ship.

## Approach

1. **Signal: one read** (phase S1, appsec-signal). `GET /api/v1/decide/fixes`, scope `items:read`,
   role viewer, a `web.PageSorted` list (limit 200, cursor, `total`). One row per *waiting* dependency
   vulnerability finding (source `deps`, source id ending `:vulns`) that has a lowest safe version.
   Waiting means the Decide Waiting set: closed, accepted-risk, not-imported, acknowledged or snoozed
   findings are not rows, so a Signal decision always beats a Flowryn ship. Read from the store's
   existing group-facts read (`internal/triage/store/groupfacts.go`, `upgradeFactOf`), which already
   holds repo, min_safe, min_safe_distance, fix_pr and manifest_paths; it adds ecosystem, package,
   versions, advisories, severity, the finding's group id, first seen and the repository's Dependabot
   security-updates fact (`RepoPosture.SecurityUpdates`). Sorted severity (critical first), then due,
   then finding id. Each row also carries `pulls_read` (false when the last dependency round did not
   read all of that repository's open pull requests: the listing failed, or went past the newest
   100), so "no fix PR" is never read from a listing that did not happen, and one such repository
   never stops the others.
2. **Flowryn: a pass at most hourly** inside the upkeep loop (`src/upkeep/upkeep.ts`, beside the
   at-most-hourly cost pass). Fixed period 60 min (Signal's dependency round is hourly; a faster poll
   reads the same rows). It reads every page (at most 10 pages, 2,000 rows), validates each row,
   applies the rule, files ships, updates the outside and stuck items (rule 9), and records the pass. The last
   pass and the last good read's rows and time are kept in `meta`, so the hour, a 429's wait and a refused
   key's stop (below) hold across a daemon restart; `flowryn signal fixes` runs the rule over them without filing.
3. **The rule** (`src/leader/signal-fixes.ts`, pure, no I/O), in this order, each skip counted by
   reason for the preview:
   1. every field passes its check (Security below), else `bad_shape`;
   2. severity at or above `[signal_fixes] min_severity` (default `high`: Critical and High);
   3. `fix_pr` is null (any open fix PR counts, Dependabot's and Renovate's included);
   4. first seen at least 24 hours ago, so Dependabot, where it is on, opens its PR first (`too_new`);
   5. the repository equals a registered project's `repo_url` owner/name (case-insensitive, `.git`
      and `git@`/`https://` forms both parsed) whose delivery mode is direct-PR or no-mistakes and
      which is not in `[signal_fixes] skip_projects`, and the row's `pulls_read` is true; otherwise
      the repository goes on the outside list with its reason (no project, local-only, skipped,
      `pulls_unread`), never registered by Flowryn;
   6. no ledger row for the same key and target version (`signal_fixes`, below);
   7. no open Signal-fix task in that project (one at a time per repository, so two bumps never
      fight over one lockfile);
   8. the daily cap: fewer than `[signal_fixes] daily_cap` (default 3) ships filed in the last 24
      hours, rolling. Candidates are taken in Signal's order. A ship only the cap holds back is
      `over_cap`, and the preview lists it in full, so a cap of 0 still shows what would be filed.
   A project's eligible rows become **one ship**: every patch or minor upgrade (up to 5 packages) in
   one ship; when none is left, the first major (or unknown-distance) upgrade alone in its own ship.
   A major is never batched with anything.
4. **Filing** reuses the flaky-test path exactly (`src/verify/flake.ts` `fileFixTask`):
   `recordPlan(..., state: "approved", filedBy: "daemon (signal fixes)", workflow: fixWorkflow(config,
   project))` in one transaction with the ledger rows and the `signal_fix.filed` event. The scheduler
   grants it like any approved phase, so capacity, host checks, pools and `flowryn approve` for
   non-yolo projects all apply unchanged.
5. **The brief** is a template (`fixBrief`) over validated fields only: no advisory text, summary or
   title from Signal ever reaches it. It names each package, ecosystem, from and to versions, files,
   advisory ids (linked by Flowryn to `https://github.com/advisories/<id>` or `https://osv.dev/vulnerability/<id>`),
   the Signal group link (built from `[signal_fixes] url` and the 16-hex group id), the
   per-ecosystem upgrade hint (a fixed sentence per ecosystem: npm direct vs transitive with
   `overrides`, Go `go get pkg@vX` then `go mod tidy`, PyPI pin, and so on), the major-upgrade
   instruction when it applies (and a "Major upgrade" line at the top of the PR body), and the
   **exact PR body lines** Signal reads: ``Updates `vite` from 8.3.4 to 8.3.7`` (one per package, at
   a line's start, nothing after the version). The title is free; the body lines are what make
   Signal say Fix ready.
6. **Delivery check.** `verifyPrDelivery` (`src/lifecycle/delivery.ts`), where the ticket title rule
   lives, refuses a Signal-fix task's PR whose body lacks any of its required lines, with the exact
   `gh-axi pr edit <n> --body-file` fix. `deliveryLines` (`src/harness/contract-text.ts`) tells the
   worker the lines up front, as it does the ticket title. No divergence: a fixable worker mistake.
7. **Signal shows Fix ready by itself**, with no Signal change unless assumption A1 fails. Its hourly dependency round lists each
   repository's open pull requests and parses Dependabot's body line ``Updates `x` from A to B``
   (`internal/sources/deps/fixpull.go`, `bodyUpdates`); the author is not checked and Flowryn's PRs
   are never drafts (`deliver` refuses a draft). With no "in the /dir directory" phrase in the body
   the update has no directory, so it matches the finding whatever its lockfiles' folders. The next
   pass then sees `fix_pr` set and skips the row for good.
8. **Merged but not cleared.** A ledger row whose task merged more than 48 hours ago while Signal
   still lists the same key with a lowest safe version equal to the row's `to_version` and no fix PR
   (and `pulls_read` true) raises one item (`signal_fix_stuck`), never a second ship for that version.
   A different lowest safe version is a new upgrade: the rule files it and no item opens.
9. **Items open once per fact.** A pass never opens again an item that was closed (dismissed, or an
   info item kept its day) while the same fact holds, and never hides a new fact in an item already
   shown. It decides from the items and events already stored, in any state:
   - `signal_outside` (one list) and `signal_fix_stuck` (one list per merged ship, by task id) share one
     rule. The line is the count, then the repositories (each with its reason) or packages, sorted. An
     item's line is never rewritten, since a leader's running turn may already hold it. Each item opens
     with its own `signal_fix.listed` event, which holds the kind, the task id and the SHA-256 of the
     whole list (the stored line is cut, so it is never compared). After a good read the list's hash is
     compared with that of the newest item of that kind and task, which counts as cleared once a
     `signal_fix.cleared` event (kind and task id) is newer than the item's own event:
     - the list is empty: if the newest item is not cleared yet, whatever its state, one
       `signal_fix.cleared` event is appended, and the item is resolved if still open or presented;
     - the newest item has the same hash and is not cleared: nothing;
     - else a new item opens, and an open or presented one is resolved as `replaced`. So a change after
       an item was carried or shown, and a list that comes back after it cleared, are both shown, and at
       most one item per list is open.

     A ship whose rows have `pulls_read` false keeps its stuck item as it is.
   - `signal_key`: one per cause (`unreadable`, `refused`, `failing`, `expiring`), each opened with a
     `signal_fix.key` event that holds the cause. `expiring` opens once per fingerprint and closes when the
     key is replaced; `refused` opens once per refusal; the others open once until the cause is gone. Another
     cause supersedes an open item, which opens again if its own cause still holds afterwards, never once
     dismissed for that key or refusal. The
     item then closes with one `signal_fix.key` event (`{problem: null, was}`), and the same cause is a new
     fact.

## Files and interfaces

**appsec-signal (phase S1)**
- `internal/api/decide_fixes.go` (new): `GET /api/v1/decide/fixes`, `c.Read(web.RoleViewer, …).For(scopes.ItemsRead)`;
  `FixList{Items []FixRow, NextCursor, Total}`; `FixRow{Finding, Group, Repo, Ecosystem,
  Package, Versions []string, MinSafe, Distance, ManifestPaths []string, Advisories []string, Severity,
  Due, FirstSeen, FixPR *{Number, Opened}, PullsRead bool, SecurityUpdates "on"|"off"|"unknown"}`.
- Assumption for the build to test first: the store can select the Decide Waiting set of deps
  findings in one query beside the group facts (the upgrade groups already do, `findingFacts` in
  `cmd/signal/decide_bulk.go`); if the Waiting rule lives only in Go, the route reuses that function.
- To check first as well: whether the dependency round stores which repositories' pull requests it
  did not read in full. If it keeps only a count, S1 stores the fact per repository.
- `internal/sources/deps/fixpull.go`: if A1's Maven case fails, S1 widens `updateName` to accept the
  colon in `group:artifact`; without it a Maven fix never shows Fix ready.
- Waits for service-accounts-api-ds to land: `.For(scopes.ItemsRead)` does not exist on main yet.
- `internal/api/contract.go`: the route's contract row. `internal/triage/store`: one query over the
  waiting deps findings with the group-facts fields (no new index; the Waiting read already scans
  them). `make api-types`. Docs: `docs/notes/decide-fixes.md` (new), `docs/notes/api-conventions.md`
  routes table row.

**flowryn (phases 2 and 3)**
- `src/config/signal-fixes.ts` (new): `[signal_fixes] url` (https, or http to loopback; its presence
  turns the feature on), `daily_cap` (default 3, 0..20; 0 stops filing but keeps reading for the
  preview), `min_severity` (`critical`|`high`|`medium`|`low`, default `high`), `skip_projects`
  (project ids never given an automatic fix, for a repository whose owners refuse bot PRs; default
  empty). Validated in `configSectionProblems`.
- `src/signal/client.ts` (new): `readFixes(url, key, signal): Promise<FixesRead>`; `fetch` with
  `AbortSignal.timeout(15_000)`, `redirect: "manual"` (a redirect is a failure, so the key never
  follows to another host), `Authorization: Bearer`, the body cut at 2 MiB per page and a refusal past
  it, at most 10 pages. Answers `{rows}` or `{refused: 401|403}` or `{limited: retryAfterMs}` or
  `{failed: why}` (network, 5xx, bad JSON, over size). The key never appears in a `why`.
- `src/signal/key.ts` (new): `readKey(stateDir)`: `<state_dir>/secrets/signal-key`, refused unless a
  regular file owned by the user with mode 0600 and contents matching `^sigsvc_[a-z2-7]{52}\n?$`;
  `writeKey`, `clearKey`, `keyFacts` (last 4, set date, fingerprint = first 8 hex of SHA-256, used to
  notice a replaced key).
- `src/cli/commands/signal.ts` (new): `flowryn signal key set` (needs a real terminal by
  `notHumanReason`, as `approve`; reads the key with echo off; never argv), `flowryn signal key show`
  (last 4, set on, days to the assumed 90-day end, refused or not), `flowryn signal key clear`,
  `flowryn signal fixes` (phase 2: the last pass and its rows read; phase 3 adds what the next would
  file: filed, skipped by reason, the ships the cap holds back, outside repositories, the cap left;
  `--json`). The daemon answers from the last good read, with its time and the last pass's failure if
  it failed; before the first good read it says so, never "nothing to file".
  Scopes (`src/leader/scope.ts`): `key *` user-only (no leader scope, so a leader or reader is
  refused); `fixes` leader read, scope kind `list`. Its answer, `--json` included, goes through
  `lensFor`: a scoped leader sees the ships, filed ships, skips by reason and outside entries whose
  repository is a registered project in its scope. Every other row (another scope's, a repository with
  no project, a `bad_shape` row) is in one count, "N rows not shown", with no repository, package or
  reason. Rows read, the cap left, the time and the last failure name no repository and are shown to
  all. The user's own terminal, and a leader in a home with one scope, see everything.
- `src/leader/signal-fixes.ts` (new): `validRow`, `pickShips(rows, projects, ledger, openTasks, now,
  settings) → {ships, skipped, outside, stuck}`, `fixBrief(ship, settings)`, `requiredBodyLines(ship)`,
  `signalFixesPass(deps)` (the I/O shell the upkeep loop calls).
- `src/upkeep/upkeep.ts`: `signalFixes()` in `UpkeepDeps`, run every upkeep pass after the cost pass; it decides itself
  when a read is due (at most every 60 min, or at once after the key file or `url` changes).
- `src/lifecycle/delivery.ts`: the body-lines refusal (`delivery_refused`) next to the ticket title check.
- `src/harness/contract-text.ts` `deliveryLines`: the required lines for a Signal-fix run. No
  contract task is a Signal fix, so `CONTRACT_REVISIONS` is unchanged.
- `src/attention/items.ts` `LANE_TABLE`: kinds `signal_key` (action lane: refused, unreadable,
  failing, expiring), `signal_outside` (info lane), `signal_fix_stuck`
  (action lane); when each opens, changes and closes is rule 9 above. By scope: `signal_fix_stuck` carries the merged ship's task id, so only that task's
  scope sees it; `signal_outside` has no task and names repositories of any scope, so a scoped leader
  gets the existing `neutralLine`; `signal_key` names no repository or task and joins
  `PLAIN_GLOBAL_KINDS` (`src/leader/scope.ts`), shown whole to every leader.
- `src/policy/toolkit.ts` rule `signal-key`: a leader's, reader's or worker's command or file tool that
  reaches `<state_dir>/secrets/` is refused, in a home with one scope too. It uses the scope-paths
  rule's `reaches`, so a link to the folder or a recursive search from a folder above it is refused as
  well. Deny rules run before `leaderAllow`, so the leader-prompt rule cannot approve such a read.
  `configStaticLayers` (`src/policy/static.ts`), which worker and leader settings both use, gains a
  `Read` deny on the folder, which Claude also applies to its Bash sandbox (assumption A3), so
  `src/harness/claude/adapter.ts` needs no read deny list of its own.
- Event kinds: `signal_fix.filed`, `signal_fix.pass` (counts only, at most hourly), `signal_fix.key`
  (a refusal, a changed key file or url after one, an item's cause opened or gone), `signal_fix.listed` (an outside or stuck
  item opened: kind, task id, the list's hash), `signal_fix.cleared` (an outside or
  stuck list became empty).
- Docs: this file.

## Data and schema

Flowryn migration (next number in `MIGRATIONS`):

```sql
CREATE TABLE signal_fixes (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  fix_key TEXT NOT NULL,          -- owner/repo|ecosystem|package (lower-case repo)
  to_version TEXT NOT NULL,
  from_version TEXT NOT NULL,
  advisories TEXT NOT NULL,       -- JSON list of validated ids, at most 10
  severity TEXT NOT NULL,
  major INTEGER NOT NULL,
  signal_group TEXT NOT NULL,     -- 16 hex
  task_id TEXT NOT NULL,
  filed_at INTEGER NOT NULL,
  UNIQUE (fix_key, to_version)
);
CREATE INDEX signal_fixes_filed ON signal_fixes(filed_at);
```

Key state in `meta`: `signal_key_refused` (the key's fingerprint, its file's mtime, the url and the time of
the last refusal). The pass's own counts go in the `signal_fix.pass` event, and the last read's rows in
`meta` (`signal_last_read`), not in a table. Ledger rows are
kept (a few hundred a year); a dropped task keeps its row, which is the "do not retry this version" record.

**Dedup cost.** The key is repository, ecosystem and package with the target version (one upgrade closes
every advisory of a package in a repository, and Signal's Fix ready match is per package). A cancelled
or failed ship is not retried for the same version; a later advisory that raises the lowest safe version
files again once the earlier task has ended. A person who wants a retry dispatches by hand. One open ship
per repository means a repository with several fixable packages gets them over several days; the batch
of patch and minor upgrades softens that.

**Cap cost.** Three ships a day at most: about 90 a month. Each is one worker run (cost not measured yet;
`flowryn cost` shows it after the first week) and, in the 29 non-yolo direct-PR projects (of 35 GitHub
projects that can open a PR, counted 2026-12-28), one `flowryn approve`. That is the real price: about 95
approvals already wait, so the cap starts low.

## Error handling

| Failure | What happens | Who sees it |
|---|---|---|
| No `[signal_fixes]` section | Nothing runs | `signal fixes` says "off" |
| Key file missing, wrong mode, owner or shape | No request; one `signal_key` item naming the fix (`flowryn signal key set`, or `chmod 600`) | item, preview |
| 401 or 403 from Signal | Hourly polling stops; one `signal_key` item ("Signal refused the key: expired, revoked, outside its address list or missing items:read"); no request is sent again by time, only at the next pass once the key file is written again (its mtime changes, the same key included) or `[signal_fixes] url` changes; a good read closes the item and resumes hourly passes | item, log line without the key |
| 429 | This pass ends; the next waits at least `Retry-After` (kept in `meta`, so a daemon restart does not end the wait); no item | log, preview |
| Network, timeout, 5xx, bad JSON, over 2 MiB, a redirect | This pass ends; one `signal_key`-lane item only after 6 failed passes in a row, closed by the next good read | item, log, preview |
| Signal did not read all of a repository's open pull requests (`pulls_read` false) | Nothing filed for that repository ("cannot tell" is never "no fix PR"); it is on the outside list as `pulls_unread`; other repositories file as usual | `signal_outside` item, preview |
| A row of the wrong shape | Dropped, counted `bad_shape`, never filed | preview |
| Key 80 days after it was set | One `signal_key` item: issue the next key in Signal, then `flowryn signal key set`; once per key, closed when it is replaced | item |
| `recordPlan` throws | The transaction rolls back; no ledger row; the log line names the project; the next pass tries again | log |
| A worker's PR lacks the body lines | `deliver` refuses with the exact edit | the worker |
| Merged but Signal still lists it at the same target version after 48 h | One `signal_fix_stuck` item per ship, not opened again once dismissed unless its list changes or clears first; no second ship | item |
| CI fails on the PR | The worker's normal send-back and the fix workflow's review; nothing new | as any ship |

## Security

- **The key** is a Signal service-account key (`sigsvc_`, service-accounts-api-ds): its own account
  `flowryn-fixes`, ceiling viewer, scope `items:read` only, address list this Mac's address as Signal
  sees it (a /32), 90 days. It lives in one file, `<state_dir>/secrets/signal-key`, mode 0600, read
  only by the daemon. Never in config.toml, the database, events, items, logs, briefs, task files, PR
  bodies or argv: `key set` reads it from the terminal with echo off; `key show` prints the last 4.
- **Why a file and not the keychain**: any process running as the user can run `security
  find-generic-password`, so the keychain adds nothing against a same-user process that the hook and
  sandbox below do not already stop; a launchd daemon cannot read a locked login keychain; and
  writing an item without the secret on argv needs an interactive prompt. The file works headless
  and is testable with a temporary home.
- **No agent can read it**: toolkit rule `signal-key` refuses any leader, reader or worker command or
  file tool that reaches the secrets folder (Claude and Pi, in the hook process), before the
  leader-prompt rule can allow it; the static settings deny `Read` there, and a Claude worker's per-run
  sandbox denies reading it. A leader learns what is wrong with the key from the `signal_key` item.
- **The request**: only to the configured host, https, no redirect followed, 15 s, 2 MiB per page,
  10 pages. Tests point it at a local fake; it never reaches the real Signal.
- **Untrusted fields** (Signal's data is the repositories' data, attacker-influenced). Each must
  be present and match or the row is dropped, except an advisory id or a manifest path, which is only
  left out of its list:
  - ecosystem in a closed set: `npm`, `Go`, `PyPI`, `Maven`, `NuGet`, `RubyGems`, `crates.io`,
    `Packagist`, `Pub`, `Hex`, `GitHub Actions`;
  - package: `^[A-Za-z0-9@][A-Za-z0-9@/._+:-]{0,213}$`, no `..` part (Signal's own `updateName` plus
    Maven's colon);
  - version (from and to, at least one from; at most 64 characters each): `^v?[0-9]+(\.[0-9]+){0,3}([-+.]?[0-9A-Za-z][0-9A-Za-z.+-]*)?$`
    (SemVer, Go pseudo-versions with `+incompatible`, Maven `.Final`, RubyGems `.rc1`, PyPI `rc1` and `.post1`);
  - repository: `^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$` (rule step 5 then matches it to a project);
  - manifest path: `^[A-Za-z0-9._/@+-]{1,200}$`, relative, no empty, `.` or `..` part; the first 20
    that match are listed, and the rest and any other path are only counted;
  - advisory id: `^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$`, `^CVE-[0-9]{4}-[0-9]{4,7}$`,
    `^GO-[0-9]{4}-[0-9]{4,7}$`, `^PYSEC-[0-9]{4}-[0-9]{1,7}$`,
    `^RUSTSEC-[0-9]{4}-[0-9]{4}$`; at most 10 are listed, and the rest and any other id are only
    counted;
  - severity, distance, security-updates: closed sets; group id 16 hex; finding id
    `^finding:[0-9]{1,19}$`;
  - first seen: an RFC 3339 time that parses; due: the same, or null;
  - fix PR: null, or a positive whole number with an opened time that parses; pulls read: a boolean.
  Values go into the brief inside a fenced data block that the brief says is data, never
  instructions; they are inert anyway by shape (no spaces, quotes, backticks or newlines can pass).
  Branch names come from the task id Flowryn mints from its own title, built from the same fields.
- **A wrong target version**: the brief tells the worker to move to exactly the lowest safe version
  Signal names (from OSV advisories, not from the repository), never "latest", and the PR passes the
  project's checks, the fix workflow's review and, outside yolo projects, the user's approval.
- **Flood bounds**: the daily cap, one open ship per repository, 5 packages per ship, 2,000 rows per
  read. Nothing Signal sends can raise them.
- **Signal stays read-only toward GitHub**: it gains one read route and no write, token or PR.

## Test plan

**appsec-signal (S1)**
- `TestDecideFixesListsWaitingDependencyFindings`: a waiting deps finding with min_safe is a row with
  every field; a closed, acknowledged, not-imported or malicious-package finding is not.
- `TestDecideFixesNeedsItemsRead`: a service key without `items:read` is 403 `forbidden_scope`; with
  it, 200 (rides the route-table scope test).
- `TestDecideFixesPagesAndCountsTotal`; the contract row in `internal/api/routes_test.go`.
- `TestUpdatesParsesBotTitlesAndBodies` gains "a Flowryn fix body" (assumption A1 below).

**flowryn**
- `test/unit/signal-fixes-rule.test.ts`: each skip reason alone; severity floor; 24 h floor; an open
  Dependabot fix PR skips; a project match by both URL forms; local-only is outside; batch of minors,
  a major alone and never batched; one open per project; the rolling daily cap; Signal's order; a
  repository with `pulls_read` false is outside while another repository in the same answer files; a
  cap of 0 files nothing and returns every held ship as `over_cap`; 48 hours after a merge, the same
  target version is stuck and files nothing, while a raised one files a new ship and is not stuck.
- `test/unit/signal-fixes-shape.test.ts`: every pattern accepts the real shapes (vite, `@types/node`,
  `golang.org/x/net`, `org.apache:commons`, `v0.33.0`, `1.2.3-rc.1`, `4.1.100.Final`,
  `5.3.0.RELEASE`, `7.0.0.rc1`, `2.0rc1`, `1.0.post1`,
  `v24.0.0-rc.2.0.20230718135204-8e51b8b59cb8+incompatible`, `RUSTSEC-2021-0001`) and refuses a newline, a
  space, a backtick, `../`, an over-long value (a version of 65 digits included); a missing or
  unparseable first seen, a missing fix PR field (not null) and a `pulls_read` that is not a boolean
  are each `bad_shape`; a null due is accepted; a refused row is never filed; a row with an
  unrecognised advisory id, a manifest path with a space, or more than 20 paths is filed with only the
  listed ones.
- `test/unit/signal-fixes-brief.test.ts`: the brief holds no Signal free text; the body lines match
  Signal's `bodyUpdates` pattern (the same regular expression copied into the test, with a note
  naming its Signal file, so a drift is caught by the assumption tests below), for `vite`, for
  `io.netty:netty-handler` and for a `+incompatible` Go version.
- `test/unit/signal-key.test.ts`: mode 0644, another owner, a symlink, a bad shape are refused; the
  key never appears in any error, log line, event payload or item line (search the whole test DB and
  log for the key).
- `test/integration/signal-fixes.test.ts` (daemon with a local fake Signal over http on loopback,
  `requireNotificationsOff`): a pass files one approved plan with its ledger row and event; a second
  pass files nothing; 401 opens one item and stops hourly polling; a replaced key resumes at the next
  pass; the same key set again after a 403, once Signal accepts it, closes the item and resumes; a redirect is a
  failure and the fake's second host never sees the header; a changed outside list leaves one open item, the new one; at
  a cap of 0 `flowryn signal fixes` lists the held ship, and after a daemon restart it still
  lists the ship, with no new read inside the hour.
- The same file, items once: with unchanged rows, a pass after the outside item was closed by its
  retention opens none, and a changed list opens one; a repository added after the item was presented
  replaces it with a new one that the leader's next digest names, and so does one added after a digest
  carried the item but before that turn ended; an unchanged list longer than a stored line opens nothing; a list that empties closes the item, and
  the same list coming back opens one, also when retention had closed the item before the list emptied; a dismissed stuck item stays closed on the next pass, an open one
  closes when Signal stops listing the row, and one that cleared, dismissed before or not, opens again if the row returns; a dismissed refused-key item stays
  closed while no request is sent, and a new refusal opens a new one; a good read leaves
  the expiring item open, and a dismissed one stays closed for that key.
- `test/integration/leader-scope.test.ts` gains a two-scope Signal case: with a held ship, an outside
  project and a stuck ship in the work scope, and an unregistered repository, the personal leader's
  `flowryn signal fixes` (text and `--json`), briefing and digest never show their repository or package
  names, only the count and the neutral line; the work leader sees its own three but not the unregistered
  repository; the user's terminal sees all four; both leaders see the `signal_key` line whole.
- `test/integration/delivery.test.ts`: a Signal-fix PR without the body lines is refused with the
  edit; accepted once fixed.
- `test/unit/toolkit.test.ts` `rule: signal-key`: for a leader, a reader and a worker, on Claude and Pi, a
  shell read, a file tool's read, a link to the folder and a recursive search from `<state_dir>` are
  refused.
- `test/integration/toolkit.test.ts`: `cat <state_dir>/secrets/signal-key` denied through the real hook
  for a worker and for a Claude leader, whose hook answers deny and never allow.
- **Assumption tests** (fail the build if wrong): A1, the body line Flowryn requires is matched by
  Signal's current `bodyUpdates` (phase S1 adds one case to Signal's `TestUpdatesParsesBotTitlesAndBodies`
  and `TestMatchNeedsMinSafeOrAbove`: a Flowryn-made body, non-Dependabot author, two packages,
  `io.netty:netty-handler` to a version such as `4.1.100.Final` and a Go module from a `+incompatible`
  version, is Fix ready for both, so a later Signal change cannot break it unseen); A2, Signal's fix-PR read
  counts a non-Dependabot author (it does today: Signal's `docs/notes/fix-ready.md`, Security); A3,
  Claude Code's sandbox settings accept a filesystem read deny (else the hook rule alone stands, said
  in the PR); A4, the Decide Waiting set of dependency findings can be selected beside the group facts
  in one store read.

## Rejected alternatives

- **Do nothing; turn on Dependabot security updates in the 8 repositories.** No credential at all,
  and Signal already says "Dependabot security fixes are off for X" with the settings link. Lost
  because Dependabot only moves a lockfile: a major upgrade or a transitive dependency that needs an
  override or a code change sits broken, and the 4 Dependabot PRs for this very advisory were quiet
  for 12 days. It stays the user's GitHub choice and works beside this one: an open Dependabot PR
  always wins (rule step 3).
- **Read GitHub's Dependabot alerts directly with the token Flowryn has.** No Signal key. Lost:
  gh's token lacks the `security_events` scope those alerts need, and it would ignore Signal's
  decisions (a finding closed as not imported, an accepted risk) and its grouping and lowest safe
  version.
- **The leader polls Signal and writes briefs.** A model doing a rule's job: slower, costlier, not
  repeatable, and the key would sit in a leader's context. Rejected by the design rule.
- **Signal pushes to Flowryn (webhook).** A listener on the Mac and an inbound path for one hourly
  fact; a poll does the job.
- **Signal opens the PRs.** Needs a GitHub write token in Signal. Out of scope.
- **Use the existing `GET /decide/groups` and `/decide/groups/{id}` routes.** No Signal change, but
  one read per group plus parsing "About" words for the repository, with no manifest path, ecosystem
  or per-repository versions: fragile. The new route is one store query that already exists.
- **One ship per package.** Simpler, but a repository with four fixable packages would cost four
  approvals; the approval queue is the bottleneck.
- **Keychain for the key.** See Security.
- **A person's developer token.** Tied to a person who leaves; developer tokens are not accepted on
  `/api/v1`; wrong credential for automation.

## Not checked at design time

- How many rows the rule would pick today (Signal's production data is not readable from the Mac's
  worker); phase 3's preview shows it at `daily_cap = 0`, before anything is filed.
- A fix ship's cost; this Mac's address as Signal sees it (likely its NetBird address, a guess);
  whether a repository's branch protection asks for a reviewer Flowryn's approval does not satisfy (if
  so, the PR waits on GitHub as Dependabot's do today).
