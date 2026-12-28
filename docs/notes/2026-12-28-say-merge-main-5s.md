# One wording for "merge main"

- Status: done

The weekly maintainability scout (maintainability-drift-fl-bz) found the merge-base step spelled out at several sites after a-held-or-jk made `mergeMainText` the one instruction (docs/notes/2026-12-26-a-held-or-jk.md). The wording had drifted: the rule as its own sentence or in the brackets, capitalised or not, with or without "amend".

`mergeClause(base, { local })` in `src/lifecycle/merge-main.ts` is now the only place that says it, as a clause with no trailing period:

- remote: `Merge origin/<base> into your branch with a new commit (git fetch origin, then git merge origin/<base>; never rebase or force-push)`
- local (`{ local: true }`): `Merge <base> into your branch with a new commit (git merge <base>; never rebase or push)`

Each caller keeps its own reason before it and its own next step after it:

| Instruction | Where | Next step it keeps |
|---|---|---|
| Hold release, shared-failure fix, moved-main send-back | `mergeMainText`, `src/lifecycle/merge-main.ts` | push and let checks rerun, deliver again; or carry on with the stage |
| A verify that failed only because main moved | `behindBaseText`, `src/verify/route.ts` | rerun the touched tests, commit, push, deliver again |
| A CI wait answered merge-main | `ciWaitSteer`, `src/lifecycle/ci-wait.ts` | run the tests, `no-mistakes rerun` |
| A conflicting PR or local branch | conflict nudge, `src/reconcile/delivery.ts` | resolve, run the tests, ship again (or `deliver --local` again) |
| Main's validation policy changed | `policySteerText`, `src/upkeep/policy-follow.ts` | run the tests, ship again or rerun the pipeline |

Wording changes a worker sees: the rule is always in the brackets and lower case; the behind-main verify text no longer says "amend" (the worker contract still forbids rewriting pushed history, and the global-laws hook refuses a rebase or force-push); a local conflict nudge's "Never rebase." becomes "never rebase or push", already true for local-only work. No `CONTRACT_REVISIONS` bump: the contract text is untouched.

Left alone: endings that carry the rule but no merge step (review feedback in `src/reconcile/reviews.ts`, the red-check send-back), the leader-facing hint in `src/policy/merge.ts`, and the stacked-branch merges in `src/lifecycle/stacks.ts`, which use other commands.

## Tests

`test/unit/merge-main.test.ts` (both clauses exactly; the verify, CI-wait and policy steers contain it with their own next step); `test/unit/landing-local.test.ts` (the local conflict nudge); existing assertions in `shared-failures`, `landing-queue`, `verify-route` and `test/integration/upkeep.test.ts` follow the one wording.
