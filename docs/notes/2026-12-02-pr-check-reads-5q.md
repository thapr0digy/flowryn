# PR check reads use each check's latest run

- Status: done
- Open: not run live yet: confirm the "PR checks failed: pr-validation / pr-title, pr-validation / pr-description" alerts stop on the next PR from a repo with the PR Validation workflow

On 2026-12-02 Flowryn raised "PR checks failed: pr-validation / pr-title, pr-validation / pr-description" every few minutes on cloud#2854, box#1499 and the box SEC-227 PR, while GitHub's PR page showed those checks passing. Those repos run their PR Validation workflow on `pull_request_target` for opened, edited and synchronize. So one head gets several runs of each check. The early runs fail or are cancelled by the workflow's concurrency group, and the latest passes. GitHub's check-runs API returned every run. Flowryn's summary was red if any of them was red.

## What changed

`GitHubForge.checks` (src/forge/github.ts) now keeps one check run per app and name: the one with the later `started_at`, then the higher id, since GitHub's ids only grow. Only that run counts toward the summary's red, pending or green, and it is the run whose id gives the annotations. So:

- failed, then passed: green.
- passed, then failed: red. A check that is really red still alerts.
- cancelled, then running: pending. A cancelled run never counts as failed when a newer run exists.
- a lone cancelled run with nothing newer is still red, as before.

Commit statuses were already right: GitHub's combined status endpoint returns only the latest state per context.

Every reader of `forge.checks` gets the folded list: delivery and merge checks (src/watch/delivery.ts, the merge policy's `ciNote`), CI on main and the human-wait reads. Nothing else changes. There is no new request, token use or host, and the alert wording is the same. The fold is plain code. No model is used.

## Tests

`test/unit/forge.test.ts` "each check is judged by its latest run for the head" covers the four cases above. `test/helpers/fake-github.ts` now treats a name listed twice in `setChecks` as a later run of the same check, with its own id and a later `started_at`. It answers newest first, so a reader cannot rely on list order. `cancelled: true` makes a red run's conclusion `cancelled`. The test fails with the fold turned off.
