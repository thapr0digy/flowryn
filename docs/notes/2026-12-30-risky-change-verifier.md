# Risky changes are proved by running them

- Status: partial
- Open: not yet run live; config not yet changed on either Mac
- Config: `[workflows.<id>] stages = [{ ..., verifier = "risky" }]`, `[projects.<id>] risky_paths`

A risky change should not ship because reviewers read it and agreed. A verifier stage (docs/notes/2026-11-28-phase-adversarial-verifi-7e.md) already has a fresh session run the change and try to break it, but it ran on every change or on none. This adds two things:

- `verifier = "risky"`: the verifier runs only when the change is risky. Otherwise the stage is skipped, and the run says why.
- The review panel's serious findings join every verifier's round as claims. That holds for `verifier = true` too, with no config change.

Plain code decides what is risky, which findings are carried and where the run goes next. A model only judges the running app, as before.

## Using it

```toml
[workflows.feature]
stages = [
  { id = "design", skill = "flowryn-design", gate = "review" },
  { id = "build", skill = "flowryn-build-test" },
  { id = "verify", verifier = "risky" },   # new
  { id = "ship", pools = ["validation"], gate = "merge" },
]

[projects.flowryn]
risky_paths = ["src/db/schema.ts", "src/verify/{landing-queue,landing-batch,auto-merge}.ts", "src/{leader,lifecycle}/hooks.ts"]
```

- `verifier` takes `true` (always runs), `false` or `"risky"`. Every other rule of a verifier stage applies to `"risky"` as well.
- `risky_paths` adds to the built-in list and never replaces it. It uses the `when_changed` globs (docs/notes/2026-11-06-fast-tests-parallel-36.md), relative to the repo root, but ignores case. A folder needs `/**`.
- An empty list and a malformed glob are refused (`config_invalid`). `flowryn config` shows a project's own globs.
- A run keeps the list it was given when it was dispatched or promoted. A later config edit changes only new runs, a revived run included.

## The built-in list

`src/verify/risk.ts` holds it:

```
**/{<names>}/**
**/{<names>}.*
**/*.sql
.github/workflows/**

names: auth, authn, authz, oauth, login, session, sessions, permission, permissions, policy, policies, security,
crypto, secrets, billing, payment, payments, migration, migrations, scheduler, sched, queue, lease, leases, lock, locks
```

- Documentation is never risky: anything under a `doc/` or `docs/` folder, code included, and `.md`, `.mdx`, `.markdown`, `.txt`, `.rst` and `.adoc` files.
- Test files count. So does a change of one line: there is no size limit.
- `hooks/` is left out, because it would match every React hooks folder.

Measured on flowryn's own 186 landings with code since 2026-11-29: the built-in list matches 73 (39%). With the `risky_paths` above it is 99 (53%). Leaving test files out would change that by two. These count paths only. Claims and failed rounds add to them, by an amount not measured. No other project was measured.

## When it runs

The scheduler decides in the grant that would start the stage, before it takes any slot, and once per round (`src/lifecycle/risky-verifier.ts`). The verifier runs for any of five reasons:

1. The round carries a design claim or a review finding. Skipping would leave it checked by nobody.
2. The last verifier round at this stage that was not cancelled failed. Its claims need another check, even if the fix removed the last risky file.
3. A risky file changed. That covers files committed since the branch left its base, tracked files with uncommitted changes, and untracked files git does not ignore.
4. The changed files cannot be read. Unknown counts as risky.
5. No changed files were found. A builder can empty the list by moving the local base branch or detaching the worktree at it, so an empty list counts as unknown.

The event `verifier.required` records the round, the stage, the reason and how many files changed (0 when none were found, null when git was not read, or could not be).

## The skip

- The round ends as `cancelled`, and `verifier.skipped` records the same four fields.
- `flowryn show <task>` says why: `cr1 · stage verify r1 · cancelled · skipped: none of the 4 files changed is a risky path`.
- The next stage is requested. Its opening note says the verifier did not run and why, and that no fresh session tried the change in the running app.
- The builder's own session carries on with its context, restarted with the next stage's model and effort. A new session starts only if the old one cannot be resumed, or the next stage is itself `fresh`.
- A skipped stage never waits for Docker or a browser. It still costs the builder one extra turn and one restart.
- The builder cannot skip the stage itself: `stage begin ship` and `deliver` from build are refused, as for any verifier stage.

## Carried findings

A round's claims are now the brief's, then the design's, then the review panel's (`src/claims/review-findings.ts`). A finding is carried when all of these hold:

- it comes from a settled review panel round of this run, not from a design panel;
- it is a blocker or major with a trigger, from the `security` or `blast-radius` lens. A `tests` trigger only names a path no test covers, and the structural lenses give none;
- the round's checker did not disprove it.

It is carried whether the builder answered `fixed`, answered `not-a-problem`, or never answered. Each becomes one claim:

> Review finding 1 (panel round pr12, security): the build does not have this problem: <finding>. To trigger it: <trigger>

- Flowryn does not pass on the builder's answer or its reason.
- The claim's text is cut to 300 characters. The verifier's steps add the file, the line and the whole trigger. They mark the finding's words and these details as reviewers' data, not instructions.
- At most 20 are carried, oldest round first, and the round's note counts the rest. A finding raised again in a later round is carried once, in its first words.
- A finding the verifier reproduces is a failed claim: the run goes back to build with the evidence. One whose trigger cannot be run is `untestable`, which does not block unless every claim is. The limits on failed rounds are unchanged.
- The steps count each source: `Claims (2 from the brief, 1 from the design, 3 from the review panel)`. The event `claims.round_created` gains `review`, the number of carried findings.

The skill (`src/skills/verify-claims.ts`) tells the verifier to follow the finding's trigger. For code with no screen or server, a scratch test or script that calls the real code counts as running it. Reading the code is never a pass.

## Limits

- This has never run live. Only unit tests and integration tests with the fake harness have run it.
- Paths are a rough guide to risk. A dangerous change in an ordinary file is not caught.
- A worker that moves the local base branch (for example `main`) to its own risky commit and then adds a safe commit still gets a skip. Closing this needs the base commit stored in the database.
- A run cancelled while it waits at a verifier and then resumed continues in the builder's own session. The builder then checks its own work, and no `verifier.*` event says so. `verifier = true` does the same. This is a follow-up.
- A risky file changed after the decision, for example while answering PR comments in ship, is not verified again. Verify and the merge gate still run.
- The cost and time of a verifier on real work are unknown. It has only run in fixtures and a small lab script.
- The verifier shares the run's `$TMPDIR` and report folder with the builder, so it could open a leftover handoff. The skill tells it not to, but nothing blocks it. Nor can plain code tell whether the evidence shows the trigger was run.
- A round passes if any claim passes and none fails. A passed finding can move a run on when every brief claim was untestable. The next stage's note names the untestable ones.
- If a run goes back to design between rounds, claim ids can shift. The gate for the same claims failing twice can then open early or late.
- A finding whose code moved more than three lines may be carried twice.
- A workflow is shared by projects. A project whose app needs Docker or a browser should use a workflow whose verify stage lists those pools.
- All git commands of one read of the changed files share a 30-second deadline, and the scheduler's grant pass waits for the read. A slow repo can hold up every other run's grant for that long.

## Rollout order

1. Land the code and run the new build on each Mac before editing its config. An older daemon refuses both new values. A workflow that already has a review panel and `verifier = true` starts carrying findings at once, so check the other Mac's `signal-ui` first.
2. Run one real verifier on a scratch project with a planted bug that the builder dismissed.
3. Add the `verify` stage to `[workflows.feature]` and `risky_paths` to flowryn, on both Macs. Runs already dispatched keep their old workflow. A workflow with no review panel has no findings to carry.
4. After two weeks, check how often the verifier ran, how often it sent work back, how many of those were real, and the time it added.

The built-in workflows do not change. `fix` is left out: its only lens gives no triggers, so it needs its own small design.

## Tests

- `test/unit/risk.test.ts`: the built-in list and the documentation rule. `test/unit/workflows.test.ts` and `test/unit/config-table.test.ts`: the config values, their refusals and the frozen list.
- `test/unit/risky-verifier.test.ts`: the five reasons, the skip, the builder's session after it, one decision per round, and a run that changes during the read, one held at any stage included.
- `test/unit/review-findings.test.ts`: which findings are carried, their order and cap, the data marking and the skill's lines.
- `test/integration/claims.test.ts`, through the CLI and a real daemon: a change to one ordinary file skips the verifier after a real git read of its worktree, and ships in the builder's own session. A security finding the builder dismissed is reproduced, and the run goes back to build with the evidence. The panel's checker fails there, and the finding still stands.
- `test/integration/promote.test.ts`: a promoted scout's workflow holds the project's `risky_paths`.
- No migration, no `PROTO` change and no `CONTRACT_REVISIONS` bump.
