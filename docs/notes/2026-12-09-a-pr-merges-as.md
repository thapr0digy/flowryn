# A PR merges as tested

- Status: done
- Open: not yet run live on appsec-signal; follow-ups below
- Config: `[projects.<id>] merge_verify`

Two Signal PRs (#160, #161) were each green on the main they were opened on and red together once both landed (main at ecf19444c). 54 of 187 Signal PRs merged on a main their CI never saw. This change stops a direct PR merging on a main that moved since its last green run until the merge with today's main is tested.

## Config

```toml
[projects.appsec-signal]
verify = ["..."]
merge_verify = ["make ui-build", "go test ./ui", "make slots", "make build-changed BASE=origin/main"]
```

`merge_verify` takes `light_verify`'s grammar: a list of commands, `{ run, when_changed }` tables, or lists run in parallel; no `review`, no `rerun_failed`. It needs `verify` steps (the config check refuses it alone). Its policy carries its own kind, so a verify or light check with the same steps never counts as one. Commands come only from the project's config, never from the PR. A project without `merge_verify` keeps today's behaviour, and the gate never asks GitHub for its runs.

## How it works

- **Which main the PR was tested on.** The gate asks GitHub for the head's `pull_request` workflow runs (`GET /repos/{o}/{r}/actions/runs?head_sha=&event=pull_request`) and keeps the newest run of each workflow. Its `pull_requests[].base.sha` is the main that run tested (a `pull_request` run tests the PR merged into the base). Then it fetches `origin/<default_branch>` (bounded, through `fetchGit`).
- **Moved.** Main is unmoved only when every newest run names today's main. No run, or a run GitHub names no base for, counts as moved: the merge is re-tested, never passed by absence.
- **Gate rule 6** (`src/policy/merge-check.ts`, last in `checkGate`): moved and no passed merge check of exactly this merge refuses `merge_check_required`; a failed one refuses `merge_check_failed` with its detail. A check is matched by its commit's parents (today's main first, then the PR head), not its SHA. Every caller of a direct merge gets the rule: the merge verb, the auto-merge, the away merge, the unattended pass. It applies to direct merges only: a project with `landing = "queue"` or `"batch"` keeps the queue's own test of the merge with main, and the gate never asks GitHub for its runs. The `merge.requested` event records `merge_check`: `unmoved` or the passed check's verification id.
- **The re-test.** The auto-merge reads `merge_check_required` and builds the merge in the object store (`git merge-tree --write-tree` and `commit-tree`, nothing pushed), queues a verify of it at ref `merge:<PR URL>` with the merge policy, and waits in a new live state `merge_checking` (migration 82: `check_head`, `check_main`, `check_request`, `check_verification`). The verify runner checks it out detached in the project's verify slot (`state/verify/slots/<project>/<n>`), like every verify, with its copy of `origin/<default_branch>` pinned to the main the merge was built on (docs/notes/2026-12-28-an-auto-merge-gi.md): after the check the slot is cleaned of untracked and ignored files and reused by the next verify, never removed, and nothing is deleted by pattern. Its commands run through `runBounded`. The queue drops the request once no row waits on that merge.
- **Outcomes.** A pass returns the row to `waiting_checks` and the gate merges, unless main moved again. A failure sends the PR back with "Your PR passed alone, but merged with main at <sha> it fails", the failing step and its log tail; the row ends `sent_back` (`merge_check_failed`). A conflict is sent back as a conflicting PR is (`merge_conflict`, with the files). Flake re-runs and escalations follow the verify router. Main moving under 3 checks in a row sends the PR back to merge main (the row ends `sent_back`, `merge_check_raced`; docs/notes/2026-12-26-a-held-or-jk.md); a ship that changed since, or has its own base, holds the row instead.
- **Where it shows.** `flowryn show`, the ready line and the wait list say "re-testing the merge with main <sha> (<verify id>)". `flowryn verify show <id>` shows the check's steps and logs.

## Tests

`test/unit/merge-check.test.ts` drives the auto-merge and the gate against the fake GitHub, a scratch bare origin and real git: main unmoved merges with no re-test; main moved builds the merge on today's main and queues its steps; a pass merges and the request names it; a failure refuses and sends back; no run counts as moved; a conflict sends back with the files; main moving under every check sends back; a project without `merge_verify`, or with a landing queue, never reads the runs; the refusal names the auto-merge only when one is live. `test/unit/forge.test.ts` covers `runBases`.

## Follow-ups

- `flowryn merge` refused `merge_check_required` with no live auto-merge sends the ship back to merge main when a run tested another main (docs/notes/2026-12-26-a-held-or-jk.md); otherwise the refusal names the merge by hand, or the live auto-merge. It does not queue a re-test itself yet.
- `flowryn verify --merge-result <task>` to run the check by hand.
- Per-project counts of merges re-tested and refused.
