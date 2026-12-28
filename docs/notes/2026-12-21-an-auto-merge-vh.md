# A verify judges its head against the base it started with

- Status: done
- Open: not yet run live; the first verify of each project after the daemon restarts recreates its slots (one full checkout each)

On 2026-12-21 two appsec-signal auto-merge verifies failed only because origin/main moved while they ran: v2972 (#503, task 2-a-takeover-ys) and v3000 (#494, task 3-timeline-takes-74). Each was sent back to its worker. Now the checkout a verify runs in has its own copy of the project's refs, taken at the verify's start, so main moving mid-run cannot fail it. Plain git; no model.

## How origin/main moved

A verify slot was a worktree of the project (`git worktree add --detach` from the project's checkout). Every worktree of a repository shares its git directory, and `refs/remotes/origin/*` lives there, not per worktree. So any fetch anywhere in the project moved the ref the running verify's steps read:

- each worker's own `base-merged` guard (it fetches `+refs/heads/main:refs/remotes/origin/main` when `FLOWRYN_TASK_FILE` is set),
- the daemon's fetches in the project or a worker's worktree (`git fetch --quiet origin main` in src/lifecycle/ci-wait.ts, src/upkeep/policy-follow.ts, src/upkeep/sync.ts, src/upkeep/build.ts; the auto-merge's `catchUpWithBase` and the landing queue's fetches, which update `origin/main` as a side effect),
- a worker's or the user's plain `git fetch`.

The project's reflog for `refs/remotes/origin/main` shows it. v2972 started 03:08:01; origin/main moved at 03:08:34 (`fetch --quiet origin main`); `make lint-changed` refused at 03:08:51. v3000 started 04:29:37; its `build-changed` passed the guard at 04:29:50; origin/main moved at 04:33:54 (`fetch --quiet origin main`); after `lint-changed`'s 250 s, `ui-lint-changed` refused at 04:34:34 ("HEAD lacks 6 commits of origin/main"). The verify itself never fetches: `ensureHead` fetches the head with `--refmap=`, which moves no ref, and the daemon scrubs `FLOWRYN_TASK_FILE`, so the guard in a verify reads local refs only.

The auto-merge's merge of main (docs/notes/2026-12-10-an-auto-merge-3i.md) did run: both send-backs say `base_merge: after 3 merges of origin/main for this task`. Each of those merges was verified again, and main moved during that verify too, so the cap ran out on a busy night.

## The fix

A verification checkout (a slot, or a fallback `v<N>/wt`) is a repository of its own (`addCheckout`, src/verify/runner.ts):

1. `git init` at the checkout;
2. `.git/objects/info/alternates` names the project's objects, so no object is copied and the head `ensureHead` brought in is there;
3. `include.path` names the project's git config, so the remote, merge drivers and the rest read as in the project;
4. `git checkout --force --detach <head>` (detached first: a fetch into the branch an unborn HEAD names is refused);
5. `copyProjectRefs`: `git fetch --prune --no-tags --no-write-fetch-head <project> +refs/*:refs/* ^refs/remotes/*/HEAD`, the project's refs exactly as they are now. No object moves (they are all there through the alternates). A remote's `HEAD` is a symbolic ref naming its default branch (src/verify/changed.ts reads `origin/HEAD`), which a fetch would copy as a plain one, so it is left out of the fetch and set with `git symbolic-ref` from the project's.

A reused slot runs step 5 again in `prepareSlot` after its reset, so each verify starts with the project's refs of its own start. A resumed verify (docs/notes/2026-11-07-faster-landing-test-q7.md) runs in its slot as it was left, refs included: the steps it keeps were judged against them. Nothing else writes the checkout's refs, so a fetch in the project after that moves the project's origin/main and never the verify's.

A slot left from before (a worktree of the project) is not a checkout (its git directory must be its own `.git` and its alternates must name this project's objects), so it is never reset or resumed in. Unless its state is `released`, the project's release commands run in it first, as for any slot of the project (a refusal if they fail); then it is recreated once: removed, `git worktree prune`, `addCheckout`. Removing a checkout no longer runs `git worktree remove`: the directory goes, and the prune drops an old worktree's record.

## The merge stays guarded

Only the verify's view of the base is pinned. A head behind origin/main as it was when the verify started still fails the guard, with the line the auto-merge's merge of main reads (`behindBaseOnly`). And a PR that passed against the main its verify started with still merges only under the merge check (docs/notes/2026-12-09-a-pr-merges-as.md, the `merge_verify` law): a main moved since the last green run needs `merge_verify` passed on the merge with today's main. That code is unchanged. A merge check itself pins its copy of main further back, to the main its merge was built on, since main can move while it waits in the queue (docs/notes/2026-12-28-an-auto-merge-gi.md).

## Choices

- Its own refs, not a merge before the run: merging the current main into a scratch checkout first still lets main move during the run, so the guard still fails.
- Its own refs, not a retry of a behind-main failure: that is what the auto-merge's merge of main already does, and on a busy main each retry is outrun the same way (three tonight per task). Each try costs a validation slot and 5+ minutes.
- Its own refs, not a pinned base handed to the gate (an env variable, or `BASE=<sha>` rewritten into the step): the gate is the project's Makefile, out of scope here, and rewriting a project's step text is fragile.
- Not `GIT_COMMON_DIR` pointed at a private ref store: the steps would pass it to every git they run, in any repository, which breaks any git call outside the project.
- Not a rewrite of the worktree's `commondir` file: it edits git's internals by hand.
- A whole repository per slot, not one shared per project: two verifies of one project run at once, and one starting would move the other's refs.

A shallow project clone is not supported: its `shallow` file stays in the project's git directory, so a checkout of its own would read the cut-off history as missing objects. Flowryn's merges of main and changed-file diffs need the full history anyway.

Cost: per verify, one local `git fetch` of refs (no objects); per recreated slot, `git init`, a config write and the same checkout a worktree add did. The project's `git gc` no longer sees a slot's HEAD; it keeps unreachable objects for two weeks (`gc.pruneExpire`), far longer than any verify.

## Tests

`test/unit/verify-slots.test.ts`, "the base a verify judges against" (real git and shell steps; a gate as appsec-signal's `base-merged`):

- origin/main moved in the project between two gated steps: every step passes, origin/HEAD is still a symbolic ref to origin/main, and the project's own ref did move (fails before this change: the second gate refuses);
- a head behind origin/main at the start still fails the gate, and `behindBaseOnly` reads it;
- a reused slot takes the project's refs as they are at its next start;
- a slot left as a worktree of the project is recreated as a repository of its own and no longer listed by `git worktree list`;
- a slot left as a worktree of the project in state `may_run` has its release commands run in it before it is recreated.

`test/unit/verify-resume.test.ts` now builds a dead daemon's slot with `addCheckout`, and checks a resumed slot is a repository of its own.
