# Shared red checks: main's failure holds the PRs it blocks

- Status: done
- Open: not yet run live against a real GitHub job log redirect; a dropped fix task is not unlinked by itself (link another with `flowryn shared-failure link`); a title or body check run by a plain `pull_request` workflow still reads as shared when two PRs make the same metadata mistake (next rule if it shows up: the PR route needs main to run the check)

A red check that is main's, not the PR's, used to send every PR it hit back to its worker, each opening a "PR checks failed" item, and each worker tried to fix a failure that was not its own. Now the daemon recognises the failure, asks for one fix, holds the PRs it blocks and releases them when the fix lands. All of it is plain code (patterns, hashes, a table); no model decides anything.

## Signature

`src/forge/failure-signature.ts`. For each red GitHub Actions check of a delivered PR (and of main, when the main CI watcher reads a new red result) the delivery watcher reads the job's log tail (`GET /repos/{o}/{r}/actions/jobs/{id}/logs`, at most 6 checks per head, read once per head and set of red checks) and keeps the failing lines it names:

- a block after a summary line such as `ui-check: 2 failure(s) over 40 screens:` (its indented lines, e.g. `/posture L13: overflow`);
- `##[error]` lines, except the runner's own `Process completed with exit code N`;
- one fixed pattern per test runner: Go `--- FAIL:`, bun `(fail)`, jest/vitest `✕`, TAP `not ok N -`, pytest `FAILED`, Playwright `N) [project] › …`.

Each line is normalised: GitHub's timestamp prefix, escape sequences, ISO times, `localhost:<port>`, uuids, shas, temp paths, durations and `file.ext:line:col` line numbers become fixed words. The signature's key is a hash of the check name and the sorted lines (at most 20 kept, the rest counted). A check whose log names no failing line has no signature and is always the PR's own.

The log is untrusted: only its last 512 KiB is kept (a log over 32 MiB is not read), it is matched line by line with fixed patterns, never run or put in a shell, and only the normalised lines are stored. The token goes only to `[github] api_url`: GitHub answers with a redirect to signed storage, which is read with no credential (and only when it is https, or the API's own origin for the fake forge).

## Shared detection

`src/reconcile/shared-failures.ts`, table `check_failures` (one row per PR or `main` and check) and `shared_failures` (migration 80). A signature is shared when it is also on main's latest red read, or on two open PRs whose diffs do not touch a path its lines name (`pulls/{n}/files`, read only when a line names a path; an unreadable list counts as touched). A PR's row is dropped when its check reads green, or reads red at a new head with no signature, so an old head's failure never counts. It is recorded once while open, as `sf<N>`, with its first sighting, and opens one `shared_failure` item (P1): file one fix ship and link it with

```sh
flowryn shared-failure link sf3 <task>
```

Linking closes the item; it never opens again for that failure. A red main also opens its `main_ci` item as before (one per main result, not per failure): one fix ship, linked here, answers both.

A red check made by a `pull_request_target` workflow is always the PR's own. Such a workflow runs the base branch's file against the PR's metadata (title, body, labels, author) and never on a push to main or a schedule, so main can never be red on it and no fix to main turns it green; two PRs red on it together share a metadata mistake, not a broken main (2026-12-21: sf5 `pr-title` and sf6 `pr-description` on slidehq/workflows #97 and #98, held with "fix: none linked"). The delivery watcher reads it from data GitHub already gives, no names or log text: each check run's `check_suite.id`, and the check suite ids of the head's `pull_request_target` workflow runs (`GET actions/runs?head_sha=&event=pull_request_target`, one read per red head, `Forge.runSuites`). A red check in one of those suites gets no signature (its log is not read), so the PR takes the normal red path: sent back with `send_back_red`, else the leader's `checks_red`, two strikes as before. An unreadable run list cannot tell which red checks those are, so for that pass every red check of a workflow run gets no signature and counts as the PR's own, as an unreadable log does (logged; never a hold under a shared failure nothing can fix); that verdict is not kept for the head, so the next poll reads the list again; a check with no suite (a commit status) is judged as before. Checks from `pull_request` workflows keep the detection above, so a real red main shared by PRs is unchanged. Rejected: requiring a red run of the check on main (main's checks are read only for projects that push after landing, so it would lose cases like devops' sf7), and matching names or failure text (per-repo wording, guessing).

## Hold instead of send-back

A delivered PR whose every red check is a shared failure is held by the daemon (`held_by` daemon in its `run.held` event, reason `resume when: task:<fix>` once a fix is linked) with one `checks_held` info item per cause, and no `checks_red` item. The cause is the head, the open shared failures it is red on and the fix linked to each, recorded on the item's `pr.checks_shared` event (`head`, `failures`, `fixes`). A later pass with the same cause raises nothing and logs no event, even after the leader dismissed the item or its retention closed it; a new head, a changed failure set or a newly linked fix raises one more (replacing an open one), and a release starts afresh. Before this (2026-12-21) the check was "is an item open at this head", so each dismissal of a held devops PR's item brought a new one about every 3 minutes. A worker still in its slot is steered to stop; a retired one is not woken. A PR with a red check of its own as well opens `checks_red` as before, naming which of its checks are main's. The linked fix's own PR is never held on a failure it fixes: a red check whose shared failure has `fix_task` equal to the PR's task counts as its own and takes the normal red path, for each failure it is linked to. Before this (2026-12-22, appsec-signal PR #600, the fix of sf9 and sf11) the fix PR was held until it landed itself, and moved only after a manual `flowryn release`. A leader's own hold is never touched, and a hold the leader released (`flowryn release`) is not put back at that head and no longer counts as held for the failure. Holding never merges anything; auto-merge already refuses red checks.

## Release

When the linked fix task lands (its run cleaned, its watch fired or its backlog task done), or main reads green again after the failure was seen there, each PR held only for that failure is released: a delivered one is sent back (`run.shared_released`) with the instruction to merge origin/main with a new commit, push and let its failed checks run again, then deliver again; never rebase or force-push. Its green redelivery auto-merges as any delivery does. A PR read green again while held (a re-run) is released with nothing to redo.

After the fix, a PR still at a head that was recorded red before the fix landed (its `check_failures.seen_at` is at or before the failure's `fixed_at`) predates the fix: it opens no new shared failure and does not count toward one, on main or among PRs. Its PR is sent back once per head to merge origin/main, with the same instruction (`run.shared_released` with `via: needs_main` and the head), and no item opens. A run already told to merge at that head (by the release above or by this rule) and read red there again, or a run the leader holds, opens `checks_red` as before. Heads first seen after the fix that still fail the same way, and other failing checks, are a new shared failure as usual. Before this (2026-12-10, appsec-signal), a leader-held PR released after the fix counted with a sent-back PR's stale record and opened sf2 and sf3 for the same two heads. Known limit: a head pushed after the fix that did not merge main counts as new; a git ancestry check is the follow-up if that shows up.

## Visible

`flowryn fleet` shows `shared_failures`, and the briefing a "Shared red checks" section: each open failure, its fix (or the link command) and the tasks held behind it. Held-for-shared tasks are not listed under "Held by the leader".

## Tests

- `test/unit/failure-signature.test.ts`: parsing, normalising, the key and path touches.
- `test/unit/shared-failures.test.ts`: two PRs red on the same ui-check line make one shared failure and one fix item and are both held, never sent back; linking and landing the fix sends both back to merge origin/main; a PR with its own extra failure is sent back; the fix task's own PR red on the two failures it is linked to is not held and opens `checks_red` while the others stay held; a held PR's item is raised once per cause (a dismissal sticks, a fix link raises one more, a new head another); main red plus one PR; a lifted hold; after the fix lands, a PR at a head read red before it is sent back once and opens no new shared failure, a second red read at that head goes to the leader, fresh heads still failing (and a different check) open a new one while stale heads do not count; through the delivery watcher and the fake GitHub, with no token on the signed log URL; two PRs red only on a `pull_request_target` title check are not shared and are both sent back, with no log read; such a check beside a shared one leaves the PR unheld with `checks_red` naming only the shared one as main's; a run list unreadable while two PRs are red only on a `pull_request_target` check holds neither and sends both back; one unreadable once is read again on the next pass, then kept.
- `test/unit/forge.test.ts`: job log redirect, tail cap and refused redirect; a PR's file list; a check run's suite id and `runSuites` per event.
