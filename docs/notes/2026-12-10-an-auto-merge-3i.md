# A verify that failed only because main moved merges main itself

- Status: done
- Open: not yet run live on appsec-signal; a leader's own `flowryn verify` and landing-queue projects' auto-verifies keep today's route (follow-ups below)

appsec-signal's corrections scout (corrections-become-check-64, "Classes not filed") found delivered PRs whose auto-merge verify failed at the project's `base-merged` gate because main moved between delivery and verify: 22 send-backs at `make gitleaks-changed BASE=main` (exit 2) between 2026-12-03 and 2026-12-09, each a worker relaunched to run one `git merge`, and repeats escalated and held for the leader to decline (the-partner-vms-jv, gates g2210 and g2215). Now the auto-merger merges main itself when the merge is clean. Plain code and git; no model.

## The trigger

A failed verify of a PR delivery counts as "behind main only" when every failed step exited non-zero on its own (not cut off at a deadline) and its log's last 4 KiB has a line

```
HEAD lacks <n> commit(s) of <ref>
```

where `<ref>` is the run's base (`runBase`: its `dispatch --base`, else the project's default branch) or `origin/<base>` (`behindBaseOnly`, `BEHIND_BASE_LINE` in src/verify/route.ts). Any failed step without that line is real work, and the verify is routed as before. This line is the contract: a project gate that refuses a head behind its base and prints it gets the merge done by Flowryn. appsec-signal's `base-merged` prints `make <goal>: HEAD lacks N commits of origin/main: git merge origin/main (never rebase), then rerun`.

The text comes from the PR's own code, so it only proposes: git decides. A head that already holds origin/<base> is not merged (today's route), and the pushed merge must prove to add only clean merges of the base before anything is carried.

## What the auto-merger does

In the row's `verifying` step (src/verify/auto-merge.ts, `mergeBaseIfBehind`), before the flaky-test rerun and before escalation (so a repeat behind-main failure is merged too, not held):

1. Only a PR delivery at the row's head, on a project whose landing mode is `manual` (a landing-queue project's queue merges the base at its turn), and a task with fewer than `MAX_BASE_MERGES` (3) `auto_merge.base_merged` events.
2. `catchUpWithBase` (src/verify/catch-up.ts), the landing queue's own merge moved into one place both use: the worktree exists, the worker is not showing a dialog or busy (a busy one is waited for, up to `BASE_MERGE_BUSY_WAIT_MS`, 10 min after the verify ended; see "A worker still in its turn"), the worktree is clean; a bounded fetch of `origin/<base>`; a plain `git merge --no-ff --no-edit` ("Merge origin/<base> into <branch> (Flowryn auto-merge)") in the run's worktree; a conflict is read (`--diff-filter=U`) and undone (`merge --abort`); a plain push to the PR's head branch; `cleanMainMerge` from the delivered head to the pushed one. Never a rebase, amend or forced push.
3. In one transaction:
   - **merged**: `carryLanding(..., "auto_merge")` (the artifact with `carried_from`, human approvals voided, `run.head_carried` with `via: "auto_merge"`, the new head's verify queued, the ready line "head B is A plus only a clean merge of main; verify queued"), `settleHeadMove`, the old row `superseded` with reason `base_merged`, an `auto_merge.base_merged` event (`auto_merge`, `from`, `to`, `base`, `verification`, `attempt`, `request`), and a new row (`createAutoMerge`, the old row's `merge` flag) on the queued verify. No send-back, no gate change, no worker turn.
   - **conflict**: sent back as a conflicting PR is (`run.conflict_nudged` with the files), the row `sent_back` with reason `merge_conflict`, as the merge check's conflict.
   - **anything else** (already holds the base, worker not ready, worktree gone, fetch or push refused, a merge failing with no conflicted files, a proof that fails, the cap): `base_merge: <why>` on its `verify.sent_back` or `verify.escalated` event. A head that already holds the base routes as any failure; the rest get the merge-main send-back of docs/notes/2026-12-24-a-verify-that-62.md.
   - The GitHub watcher may see the pushed head first and carry it itself (its auto-merge hook then supersedes the row and starts one at the new head). The transaction then only appends `auto_merge.base_merged` with `carried_by: "watcher"`, so the cap still counts it.

A daemon stopped between the push and the transaction leaves a pushed clean merge, which the watcher carries as any merge of main made on GitHub.

## A worker still in its turn

Added 2026-12-29. The gate is a verify's first step and refuses in about a second, usually while the worker is still ending the turn that delivered. 133 of the 143 merge-main send-backs from 2026-12-15 to 12-29 were for "the worker is busy" alone, so the daemon woke a worker to do the merge it was about to do itself. The row now stays in `verifying` and each pass tries again until the turn ends; a worker busy for longer gets the send-back as before.

Merging before the first verify was measured and rejected: at the request the worker was busy in 328 of 371 cases, so it would wait for the same turn, and the refused verify it saves costs about a second.

## Why three

`MAX_BASE_MERGES = 3` per task. appsec-signal landed 166 PRs in the 6.2 days measured (about 27 a day, about 2 an hour at its busiest); a verify there takes about 4 minutes plus about 0.5 minutes in the queue. Main then moves during one re-verify with probability about 1 - e^(-2 × 4.5 / 60) ≈ 14%, so three in a row fail to settle about 0.3% of the time. Each try costs one verify slot and no worker; the fallback costs a worker relaunch, so trying is cheaper until main is storming. It is the same bound the merge check uses for "main kept moving" (`MAX_MERGE_CHECKS`). Without a cap, a gate that keeps printing the line while main moves would loop.

## Choices

- The gate's own words plus git, not git alone: merging main after any failure on a behind head (most heads, on a busy main) would make every real failure reach its worker one verify later.
- Any work, not only routine: the daemon made the merge, so it carries as the landing queue's merge does (`carryLanding`), and human records are voided as at any new head.
- Merged in the worktree, not only in the object store, so the worker's checkout matches its branch on GitHub if the work comes back to it.
- No config key and no migration: the line is fixed, the cap is counted from events, and `auto_merges.reason` is free text.

## Tests

`test/unit/merge-check.test.ts` ("a verify that failed only because main moved"; real git, a bare origin, the fake GitHub):

- a clean merge is pushed with parents (delivered head, main), carried and verified again on a new row, with no send-back and the run still ready;
- a conflict is undone (worktree clean at the delivered head, origin untouched) and sent back with the files;
- after three merges for the task, the next failure is a merge-main send-back with the cap as `base_merge`, and so is one with a dirty worktree, saying why;
- another red step and a head that already holds main each take today's route (the last saying why);
- a merge the watcher carried first still counts once;
- `behindBaseOnly`: `origin/main` and `main`, one commit, another branch, a second red step, a deadline-killed step, an empty log.

The landing queue's tests (landing-queue, landing-batch, landing-local, landing-train) run unchanged over the moved merge.

## Follow-ups

- A leader's own `flowryn verify` failing behind main (`routeManualVerifies`): the same function, another caller.
- Landing-queue projects' auto-verify: the queue merges main at its turn, but a behind-main auto-verify there still goes back to the worker first.
