# A verify reuses a pass at the same tree

- Status: done
- Open: Signal's hit rate is measured from now on (`flowryn timings appsec-signal` prints `verify_reuse`); no figure is in yet

A verify of any kind but a merge check (gate, landing batch, baseline, train candidate, light check) that would run exactly the steps a passed verify already ran on exactly the same files, under the same Flowryn build, records that pass instead of running them again. It finishes in a second or two instead of a full verify (about 12.5 minutes for Signal). Typical cases: a landing batch rebuilt after a split, retry or requeue, with main where it was; or a batch of one branch whose merge onto main gives the tree the branch's own gate verify already passed. Reuse is always on; nothing configures it.

## When it reuses

All of these must match a passed verification (`src/verify/store.ts` `passedAtTree`):

- the same project;
- the same verify policy (`policy_id`: the normalized steps in order, their `when_changed` globs, the binary and the reviewer, `src/verify/policy.ts`). A light check and a full verify with different step lists have different policies, so a light pass does not satisfy a full verify, nor a full pass a light one (the step lists do not say a full pass covers it, so it runs); the equal-steps case is below;
- the same head tree (`git rev-parse <head>^{tree}`); the commit may differ;
- the same base key (`src/verify/changed.ts` `baseKey`), described below;
- the same Flowryn build (`build_id`, migration 77; `src/verify/runner.ts` `verifyBuild`), described below;
- the same step list by name, in order. The policy leaves out the built-in laws step, so a light check whose steps equal the full verify's has the full verify's policy; since fewer-send-backs-uv the light check runs the laws step too (docs/notes/2026-12-02-fewer-send-backs-uv.md), so a full verify can reuse its pass. A light pass recorded before that change ran no laws and is not reused;
- the earlier one passed, ran every step as configured (no step was a landing batch's flake rerun of only the failed tests), and recorded a key;
- neither has a review step (`flowryn:review`): the reviewer reads the task's brief, which is not in the tree, so a verify with one always runs (`test/unit/verify-review.test.ts` reviews one tree twice with two verdicts).

A failed, errored, stopped or running verification is never reused. When the plan has a binary (`verify_binary`), the earlier pass's copy is copied into the new verification's directory; if it was pruned, the steps run.

## The base key

Steps such as Signal's `make test-changed BASE=main` choose what to run from the files changed since a base, and `when_changed` skips steps the same way. So the key holds what a step can read of the base: for the PR's base branch and origin's default branch (once each when they are the same), both the local branch and origin's copy, each branch's tree and the tree of its merge base with the head. Two verifications with the same head tree and the same key see the same changed files, whether a step diffs with two dots or three, against the local branch or origin's. A branch that does not exist is recorded as `none`. Git failing to answer (a timeout, a broken repository) means no key and no reuse.

The key is read from the project's repository after the head is fetched and before the slot is touched, so a reused pass never resets, releases or checks out a slot. It is read again when the steps pass; the pass records its tree and key (columns `tree_sha`, `base_key`, migration 71) only when the second read equals the first. A pass during which a base branch moved records no key and is never reused. Neither does a resumed verification that kept steps from before a daemon restart: those steps read the base as it was then. A merge check neither reuses a pass nor records a key: its steps read a pinned main, not the project's refs (docs/notes/2026-12-28-an-auto-merge-gi.md).

The time limits, `verify_step_timeout_min` and `rerun_failed` are not part of the policy and do not stop a reuse: they never change what a pass proved. Every other verify setting is (steps, `when_changed`, `verify_binary`, the reviewer), so changing one runs the steps again.

## The build

Flowryn's own code decides part of what a pass proves: the built-in laws step, which `when_changed` steps are skipped, how the head is checked out. So a pass is keyed by the build that ran it too, and an upgraded daemon runs a tree again even when the steps and base are the same. A compiled daemon's build is its binary's build id (the first 12 hex digits of its sha256, `src/daemon/restart.ts` `buildIdOf`). A development command (`bun src/main.ts`) has none, so its key is `dev:<pid>:<start time>`: its own passes only, since its code cannot change while it runs. Rows from before migration 77 have no build and are never reused. The key is recorded on the row (`build_id`) and in the `pr.verified` event (`build`).

## How often it hits

`flowryn timings <project>` prints `verify_reuse` when a verify of the project finished in the window: `3 of 40 verifies reused a pass (8%), skipping 37m of steps`. It counts every finished verification (gate, batch, baseline, light), and "skipping" sums how long the reused passes took to run. Each hit is also logged by the daemon (`verify v<N>: tree <tree> passed in v<M> under the same steps, base and build; reusing it`).

A step that reads something outside the tree and these refs (another branch, commit messages after the merge base, the network, the clock) is not covered by the key: its result is reused like any other. The scout (speed-up-signal-a3) found reuse safe for Signal only at an identical tree, which this keeps.

## What it records and shows

A reused verification is a normal row: `state = passed`, its steps copied with the detail `reused from v<N>` (their logs copied too), its `detail` saying which verification it reused, `reused_from` set, and a `pr.verified` event with `reused_from` in the same transaction. `reused_from` always names the verification that ran the steps, never another reuse.

- `flowryn verify show v<N>` prints `reused: v<M>`.
- `flowryn show <task>` and the gate's messages print `v<N> passed at <head> (…), reused v<M>`.
- The dashboard's landing batch card (and `flowryn show lb<N>`) says `lb<N> verify v<N> passed, reused v<M>, …` while verifying and `lb<N> landing on verify v<N> passed, reused v<M>, …` while landing; a train candidate's cell says `verify v<N> passed, reused v<M>`.

Reused rows are left out of each step's deadline history, the dashboard's typical verify length and the verify queue's expected wait, since they ran nothing.

## Tests

`test/unit/verify-reuse.test.ts`, on a real git repository: same tree, steps and base reuses (and names the verification that ran); a different tree runs; different steps run; local main or origin's main moved runs; a light pass does not satisfy a full verify (and the reverse); a failed verify is not reused; a base that moved during the run records no key; a resumed pass with kept steps records no key (`test/unit/verify-resume.test.ts`); a pruned binary makes it run; a flake rerun pass is never offered; the same tree with another history has another key; another `when_changed` glob or `verify_binary` with the same steps runs; another build runs, and with no build nothing is keyed; a light check with the full verify's steps shares its policy, but a light pass that ran no laws (from before light checks ran them) is not reused and the full verify runs. `test/unit/stats.test.ts` "flowryn timings" counts `verify_reuse`. `test/integration/landing-batch.test.ts`: a branch's own full verify passes while its light check waits, and its batch (whose head is that branch) reuses it, lands, and `flowryn timings` counts the hit.
