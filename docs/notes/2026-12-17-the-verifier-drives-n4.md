# The verifier drives the app through the project's own verify skill

- Status: done
- Open: not run live; the first refreshes are filed at the weekly pass after this lands

Some projects keep a verify skill: `.claude/skills/verify-<name>/SKILL.md` with Launch, Doctor, Drive, Evidence and Cleanup steps, and one guide per feature area in `features/` (appsec-signal's `verify-signal`). Flowryn's checking stages started the app their own way and never read it, and nothing kept its guides true. Now a checking stage names the skill when the worktree has one, and once a week each project with one gets a refresh that checks every guide against the code and the running app. The idea comes from pstack's create- and maintain-verification-skill; no text is copied.

## Checking stages name the skill

`projectVerifySkills(root)` (`src/skills/project-verify.ts`) lists `.claude/skills/verify-*/SKILL.md` under a root, sorted, at most 5. A skill whose real path leaves the root (a symlink out of the repo) is left out; an unreadable folder has none. No skill is never an error.

`verifySkillsFor(run, stage)` (`src/lifecycle/stages.ts`) runs it on the run's worktree for a verifier stage or the visual QA stage, and nothing for any other. Both the task file (`taskFileText`, written at launch and at every stage start) and the stage-start steer (`stageTextContext`) carry the result, so the worker reads which skill exists instead of guessing. When there is one, `stageInstructions` adds one line after the pools sentence, `verifySkillLine`:

- the skill is the project's instructions to the worker, trusted like its CLAUDE.md;
- start, check and drive the app with its Launch, Doctor and Drive steps and the `features/` guides for the areas the change touches, in place of the stage skill's own start step, with the stage's evidence directory as its evidence folder;
- Flowryn's rules still hold: 127.0.0.1 on a free port from 8082 to 8089, never 8081; `flowryn.run=$FLOWRYN_RUN` on any container the worker starts itself; its own browser session; everything stopped with the skill's Cleanup; the stage ends as its steps say, not with the skill's verdict file.

Without a skill the stage text is exactly as before. The rule is written once, in that line: neither stage skill body mentions it (the visual QA one is at its size budget), and `test/unit/prompts-that-keep.test.ts` checks so. A verifier still never edits the worktree; the existing HEAD and tracked-diff checks at stage done hold whatever a skill says.

## The weekly refresh

`verifySkillPass` (`src/leader/verify-skill.ts`) has no timer of its own: the upkeep loop runs it right after the maintainability scouts, whenever the weekly corrections pass ran (one helper, `Upkeep.weeklyFiling`, runs both). Its week starts at the previous `corrections.pass` event; the first weekly pass ever files nothing.

A project gets a refresh when it is a code project, not removed; its primary checkout has a verify skill; a ship of it other than a refresh landed in the week (no landed code, no drifted guide; a refresh's own index commit does not count, or each would file the next); and no refresh of it is still open (skipped with the reason, as the maintainability scout is). Each pass appends one `verify_skill.pass` event (`since`, `until`, `filed`, `skipped`).

The refresh is a one-phase approved plan filed by `daemon (weekly verify-skill refresh)` on the built-in `fix` workflow. It is a ship, not a scout, because its edits must reach the default branch through the project's merge gate: a scout's commits land only in a local-only project and are kept on a branch everywhere else ([a scout's commits](2026-12-01-a-scout-s-w2.md)). `fix` is the built-in ship with no design stage; its one-lens review is passed for a small change. Its brief:

- the skills, and the ships landed this week, to read first;
- each guide read against the current code (routes, seed facts, steps, gotchas), then Launch, Doctor and one live pass of its Drive steps, and Cleanup;
- each guide judged clean, changed or blocked, the table in the pull request body;
- today's date, the commit and each guide's result recorded in the skill's index (`features/README.md`, else its SKILL.md's Features part), so every week has a true change to deliver: a ship with no commits cannot deliver;
- only files under `.claude/skills/verify-*/` change; a product bug is a line in the pull request.

## Scope is enforced at delivery

`requireVerifySkillOnly` runs in `deliver` next to the approved-draft check. For a task the refresh filed, it lists what the branch changes since it forked from its base (`changedSinceFork`, `src/verify/changed.ts`: the newer of its merge bases with origin's and the local base branch, so a catch-up merge of origin past a stale local branch does not count main's work as the branch's) and refuses any path outside `.claude/skills/verify-<name>/` with `verify_skill_scope`, naming up to 5 paths. A diff git cannot list refuses too. The project's merge gate and the PR review then see the same diff.

## Opting out

No new setting. Under autonomy `manual` the refresh waits for `flowryn dispatch`; leaving it open or dropping it skips later weeks for that project. A project that wants none has no verify skill.

## Not in this change

- Writing a verify skill for a project without one (pstack's create-verification-skill): done in docs/notes/2026-12-28-a-busy-project-vw.md.
- Counting the refresh's live pass against the `docker_env` pool: the `fix` build stage holds only a worker slot.

## Tests

- `test/unit/workflows.test.ts`: the QA and verifier stage text names the skill when the worktree has one and adds nothing else; neither does without one; a build stage never; a skill folder symlinked out of the worktree is ignored.
- `test/unit/maintainability.test.ts`: one refresh (`fix` ship, approved, filed by the refresh) for a code project with a skill that landed a ship; none without a skill, for a quiet or a notes project, for a week whose only landed ship is the last refresh, while one is open, or on the first weekly pass. Delivery: a skill-only branch passes, one that also changes product code or another skill is refused naming them, another task is never checked; a branch that merged origin's main past a stale local main still passes.
- `test/unit/upkeep.test.ts`: on the corrections pass's weekly timer, one refresh per eligible project, never twice in the week.
- `test/unit/prompts-that-keep.test.ts`: no stage skill body carries the rule.
