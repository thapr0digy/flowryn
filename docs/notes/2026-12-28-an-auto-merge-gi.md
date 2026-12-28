# A merge check judges the merge against the main it merged

- Status: done
- Open: not yet run live

On 2026-12-28 the auto-merge of appsec-signal PR #1025 (task 4-a-failed-23, am2765) was sent back, then held, for a reason that was not its code. Its merge checks v4211 (at 824aff92) and v4252 (at 30f1e72f) failed only at `make build-changed BASE=origin/main`, whose `base-merged` prerequisite said "HEAD lacks 11 commits of origin/main". Each merge check's head was the PR merged with main as it was when the check was queued. Main landed 10+ commits while the check waited in a long queue, and the check's checkout copied the project's refs at its start (docs/notes/2026-12-21-an-auto-merge-vh.md), so its `origin/main` was newer than the main the merge contained. Now a merge check's copy of main points at the main its merge was built on. Plain git; no model.

## How it works

A merge check is a verification whose ref is `merge:<PR URL>` (docs/notes/2026-12-09-a-pr-merges-as.md). Its head is a commit Flowryn built in the object store with main first (`mergeInStore`, src/verify/object-merge.ts: `commit-tree -p <main> -p <PR head>`), so its first parent is the main M it merged.

1. After `ensureHead`, `runVerification` (src/verify/runner.ts) reads the pin with `mergeCheckPin`: null for any verification whose ref is not `merge:`; otherwise `git rev-list --parents -n 1 <head>` in the project must show two parents, and the pin is `{ branch: <project default_branch>, sha: <first parent> }`.
2. `copyProjectRefs` copies the project's refs as before, then with a pin runs `git update-ref refs/remotes/origin/<branch> <M>`, and the same for `refs/heads/<branch>` when the checkout has that local branch. `origin/HEAD` stays the symbolic ref to `origin/<branch>`, so `when_changed` diffs, `changedSinceBase` and steps reading `origin/HEAD` all see M.
3. Every path that copies refs passes the pin: a new checkout or recreated slot (`addCheckout`, `recreateSlot`), a reused slot (`prepareSlot`), and the fallback `v<N>/wt`. A resumed merge check runs in its slot as it was left, refs included, so it is already pinned.

Plain PR verifies, landing trains, batches, baselines and light checks are never pinned.

## The merge stays guarded

Whether M is still today's main stays the gate's question, unchanged: rule 6 (src/policy/merge-check.ts) matches a passed merge check by its commit's parents and needs the first to be today's main. If main moved, the auto-merge builds and queues another check, up to `MAX_MERGE_CHECKS`, then sends the PR back to merge main (`merge_check_raced`). The `merge_verify` law in AGENTS.md holds as it was. What changes is that each check can now pass when the merge is good, so a fresh check is needed only when main moved, not failed every time it did.

## Errors

- A `merge:` head that is not a two-parent merge, or one `git rev-list` cannot read: the verification ends `error`, "merge check head <sha8> is not a merge of main and the PR head: it has N parents" (or git's words). Never judged against the moved main instead. The auto-merge routes an errored check as before.
- The project row gone: `error`, "project <id> is gone".
- `update-ref` failing: the refs copy fails with "pinning <ref> to <sha8> failed: <git's words>", like its other steps: a reused slot is recreated, and a new checkout that fails ends the verification `error`.

## Security

The pin comes only from the commit Flowryn built, never from a PR branch. Only the auto-merge's `startMergeCheck` queues `merge:` requests; the queue cancels one that no `merge_checking` auto-merge holds at that head (`stillWanted`, src/verify/start.ts); `flowryn verify` takes a PR URL, never a `merge:` ref. A plain PR verify is not pinned, so a pushed branch whose first parent is an old main gains nothing. The ref is written only in the verify's own checkout repository, never the project's.

## Choices

- First parent of the merge, not `auto_merges.check_main`: the same value, read from the object Flowryn built, without tying the runner to the auto-merge's table; the gate already matches a check by its parents.
- The project's `default_branch`: the name `startMergeCheck` read M from.
- The local branch too, when present: a step may diff against `main` rather than `origin/main` (appsec-signal's `make slots` runs `-base 'main'`).
- A pinned merge check neither reuses a pass nor records a reuse key (docs/notes/2026-11-25-skip-a-batch-z7.md): the key describes the project's refs, not the pinned base its steps read, so a plain verify of the same tree (a branch that merged the same main itself) could otherwise reuse a pass its own guard would refuse. A merge check's tree is new each time anyway.
- Not rebuilding the merge with today's main at start: main can move during the run as well, and the gate would need to learn the new head.
- Landing-train candidates and batch heads are also merges built in the store; not pinned here, as none was seen failing this way. A follow-up if one is.

## Tests

`test/unit/verify-slots.test.ts`, "the main a merge check judges against" (real git; a `base-merged`-style guard):

- a merge check passes the gate when main moved (origin/main and main both after M) before it started; its `origin/main` and `main` are M, `origin/HEAD` is still symbolic, the project's ref did move (fails without the pin);
- a pinned merge check's pass records no reuse key, and a plain verify of the same tree runs its steps and fails;
- a reused slot pins a merge check's main too (fails without the pin);
- a plain PR verify of the same merge head behind a moved main still fails, read by `behindBaseOnly`;
- a branch missing a commit of main still fails;
- a `merge:` head that is not a two-parent merge ends `error`, naming it;
- `mergeCheckPin`: the first parent for a `merge:` ref, null for a PR URL, an error for a gone project.
