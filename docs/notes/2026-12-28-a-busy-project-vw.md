# A verify skill for a busy project without one

- Status: done
- Open: not run live; whether a worker's first skill survives the live pass it must run, and how often a project has nothing to drive, are left to the first real weeks

A checking stage names a project's verify skill when it has one (docs/notes/2026-12-17-the-verifier-drives-n4.md), and a weekly refresh keeps it true. A project with no skill got neither. Now the same weekly pass also files a write: an approved `fix` ship that writes a verify skill for the busiest project without one and proves it with one live run. The idea comes from pstack's create-verification-skill; the text is Flowryn's own.

## What is filed, and when

`verifySkillPass` (`src/leader/verify-skill.ts`) runs on the weekly corrections timer, right after the maintainability scouts. Nothing new: no timer, no setting. It makes the refreshes as before, then at most one write, in the same transaction and under the same `verify_skill.pass` event. The pass's `filed` list now tells a refresh from a write by `kind`, and the upkeep line reads "verify-skill task".

The write is an approved one-phase plan on the built-in `fix` workflow, filed by `daemon (weekly verify-skill write)`. Like the refresh it is a ship: it reaches the default branch through the project's merge gate, and under autonomy `manual` it waits for `flowryn dispatch`.

## Who is a candidate

- A code project, not removed, whose primary checkout has no verify skill.
- At least 2 ships landed since the previous weekly pass. Refreshes and writes do not count (`verifySkillTaskKind` tells them apart by the plan's filer).
- No plan filed by the writer for it, in any state. A dropped, failed or merged write all use up the one try. Dropping a write is how a project opts out for good.
- Not Flowryn itself. `flowrynCheckout()` (`src/build-stamp.ts`) gives the checkout this flowryn runs from: the build stamp's source for a compiled binary, else the source tree of a dev run, else none. `sameCheckout` (`src/util/checkout.ts`) compares it with the project's path after resolving symlinks and trailing slashes, and treats a linked worktree of the project as the same checkout. With no checkout at all, nothing is excluded. No name is typed anywhere.

Of the candidates the one with the most ships wins; a tie goes to the lower project id. The first weekly pass files nothing, as before.

## The brief

`writeBrief` is one template, filled with the project, the date and the ships that landed with no skill to check them. It asks the worker to:

1. Work out the surface (web UI, CLI or TUI, API, desktop), the repo's own start command, how an agent can drive it with the harnesses already there, what evidence it can take, and whether two instances can run together.
2. Write `.claude/skills/verify-<name>/` with Launch, Doctor, Drive, Evidence, Cleanup and Helpers, plus `features/README.md` and a guide for each of the 3 to 5 main features.
3. Write Flowryn's rules into the skill, since unattended workers follow it: 127.0.0.1 on a port from 8082 to 8089 and never 8081, containers labelled `flowryn.run=$FLOWRYN_RUN`, its own browser session, evidence under `$TMPDIR`, stop only what it started, and one plain command per Bash call.
4. Prove it once: Launch, Doctor, one guide's Drive steps, Evidence and Cleanup, then check the evidence survived Cleanup. A skill that was never run is a draft, and the pull request says what ran and what did not.
5. Add one pointer line to the root `CLAUDE.md` (or `AGENTS.md` when `CLAUDE.md` only imports it). With neither file, create `CLAUDE.md` holding only that line.

## Delivery scope

`requireVerifySkillOnly` tells a refresh from a write by looking the task's kind up. A refresh may change only `.claude/skills/verify-*/`, as before. A write may also touch the root `CLAUDE.md` and `AGENTS.md` and nothing else. For those files `lineCountsSinceFork` (`src/verify/changed.ts`, `git diff --numstat` from the fork point) must show no removed line and at most 3 added lines between them. A rewritten or deleted line, a rename or a 4-line `AGENTS.md` is refused with a hint to keep one pointer line; only that line-count refusal carries the hint. A nested `CLAUDE.md` is refused as a stray path, with a hint that names the skill folder plus at most 3 added lines in the root `CLAUDE.md` or `AGENTS.md`. A binary pointer file is refused because its lines cannot be counted. A missing final newline does not count as a changed line (`--ignore-cr-at-eol`), so a pointer line can be appended to a file that lacks one. A new `CLAUDE.md` holding one line passes. This delivery check is the rule's only enforcer, so `AGENTS.md`'s rules table, which is for corrections made twice, gets no row.

## No surface

A project may have nothing to drive. The worker then makes no commits and ends the build stage with a `blocked` report whose first non-empty line starts with `No surface:`. The `report` verb (`src/lifecycle/worker.ts`) calls `closeNoSurfaceWrite` before it opens an item. When the run is a write's, the status is `blocked` and the marker matches (case-sensitive), Flowryn requests a daemon cancel with that line as the reason and no resume note. That is a stop: the reconciler stops the worker as it does for the landing batch's cancel, and no item reaches the leader. The reply carries `closed: "no_surface"`.

- Any stage's report closes it; there is no stage check.
- The `verify_skill.no_surface` event is appended once per run. A second marker report, or one after the cancel was requested, does nothing more and is still recorded as a report event.
- A refresh, an ordinary task, a `failed` status, `no surface:` in lower case, or the marker on a later line after other text does not close anything.
- The writer's plan stays on record, so the project is never filed again.

## Not in this change

- No retry for a project whose write failed or found nothing. One try, then a person decides.
- No second write in a week, and no write for a project with fewer than 2 landed ships.
- No new lens or workflow; the write is an ordinary `fix` ship with its own brief.

## Tests

- `test/unit/checkout.test.ts`: `sameCheckout` for equal paths, a trailing slash, a symlink either way, a linked worktree of the project (another repo's is not), a similar prefix, and a missing path or garbled `.git` file; `flowrynCheckout` without a build stamp is the source tree's root.
- `test/unit/maintainability.test.ts`: the write is filed for the busiest skill-less project, ties by id, one a week, in the one event; not for one landed ship, a notes or removed project, or a project with a skill; an earlier write in any state (open, landed, dropped) excludes the project and the next candidate is filed; a landed refresh or write is not counted as work; Flowryn's own checkout is never filed, and with no checkout known it is; the first weekly pass files nothing; the brief carries the skill's shape, the worker rules, the live proof and the marker. Delivery: the skill plus up to 3 added lines across the two pointer files passes, a new `CLAUDE.md` included; 4 added lines, a changed line, an emptied pointer file or a nested `CLAUDE.md` is refused; product code is refused for a write, and a refresh may not add a line to `CLAUDE.md`. No surface: a blank first line then the marker closes with one stop-cancel and one event, and a second report adds neither; lower case, the marker on line 2, a `failed` status, a refresh and an ordinary task change nothing.
- `test/integration/leader-relay.test.ts`: through the real `report` verb, a write's `No surface:` blocked report returns no item, requests one cancel and appends one event, even when reported twice; any other blocked report from a write, or the marker from an ordinary task, opens its item as today.
