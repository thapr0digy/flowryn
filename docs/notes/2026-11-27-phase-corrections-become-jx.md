# Corrections become laws without a reminder; laws are re-proved weekly

- Status: done
- Open: the setup's live run (appsec-signal's `make test-changed` bringing up its test Postgres) is proven only by the fixture test; the next weekly re-prove is its first live run. And a proof can count for the wrong reason. A Go package's `*_test.go` from HEAD laid over an old commit can fail to compile, and a helper defined in a test file is HEAD's. A proof that only fails to compile or load is now reported: the law stays proven, with "(fails only to load at <commit>)" in its detail (docs/notes/2026-12-17-a-fix-s-4h.md). Follow-up: record per law the test its proof commit must fail on. Not built: it needs a Proven on syntax change

Phase 3 of plan p152. Phase 1 (docs/notes/2026-11-27-phase-the-laws-ib.md) made each project's AGENTS.md `## Rules and their checks` table its laws. Phase 2 (docs/notes/2026-11-27-phase-global-laws-iq.md) added the global laws. This phase does three things. A mistake corrected twice gets a law filed without the leader remembering to. Every project's old lessons are sorted once into law, fact or stale. And every law is re-proved each week. It extends the corrections pass (docs/notes/2026-11-22-phase-corrections-become-7t.md) and adds no new registry.

## A repeated class files its scout at once

The weekly pass still runs. Between weekly passes, the upkeep loop now looks for a repeated class at most once an hour (`CLASS_CHECK_MS`), never in the same pass as the weekly one. That check is `classPass` (`src/leader/corrections.ts`). For each project that is not removed and has no corrections scout open, it reads the corrections since the project's last scout, at most a week back. If two of them are one class, it files the scout now, the same one-phase `corrections` plan the weekly pass files. The scout's body names the pair ("Filed early: m1 and m2 look like one class; start there").

Deciding the class for real is judgement, so the scout's model groups the list. The trigger is plain code (`repeatedClass`):

- A lesson learned again with `--correction` in the window is one correction made twice, so it is a class by itself. Its list line's source reads `lesson learned again`, and both the weekly pass's two-correction minimum and a Checks-to-ship entry's evidence count it as two corrections, so an entry citing only that lesson is filed.
- Otherwise, two corrections from different tasks match when their content words overlap. Content words are lower case, three letters or more, with stopwords, ids (`q12`, `m4`) and possessives dropped and a plural's `s` cut. A match needs at least 3 shared words, making up at least half of the shorter correction's words.
- Two corrections in one task never match. They are one incident relayed twice, such as an answer and the steer that passes it on.

A false match costs one scout run, which may report that the class is already enforced. A missed match waits for the weekly pass. A filing appends one `corrections.class` event (`filed`: project, plan, task, corrections, repeat). A check that files nothing records nothing, so it can run hourly. It never moves the weekly pass, whose state stays the last `corrections.pass` event.

**Each list starts where the last one ended.** A project's weekly or early scout now lists only the corrections made since its last corrections scout was filed (the newest plan by `CORRECTIONS_FILER`), at most a week back. Before this, the weekly list always covered the last 7 days, so a scout could get corrections a previous scout had already grouped. The class check still compares across the whole week: a new correction that repeats an older one from before the last scout files a scout, and every older correction of the week that a new one repeats (by the same word overlap, from a different task) joins the list so an entry can cite both, whatever filed the scout early (a lesson learned again, or another pair) and in the weekly pass too. A pair both from before the last scout never triggers again.

Dry run, 2026-11-27, on a copy of the live database:

- Flowryn's 7 days: the trigger matches q124 and q125, both answered accept-without-ci. This is the class the 2026-11-22 scout found by hand.
- appsec-signal: it matches two leader "idle since your background job ended" check-ins. Leader steers already count as corrections (the 7t note). So appsec-signal will get an early scout most weeks, one at a time, since an open scout blocks the next.

## Breaks on main are corrections

Task a-break-on-vm. Main kept breaking (Signal's push CI and nightly, live checks, load tests) and the leader filed each fix by hand, so nothing saw the same break come back. Now each break on a project's main is one more correction in the list, and the class check above files the scout when one repeats. No new table, timer or pipeline: `mainBreaksOf` (`src/leader/corrections.ts`) reads two events that are already appended in their own transactions.

- **A red CI result on main.** `main_ci.result` (docs/notes/2026-12-02-the-leader-wakes-xn.md) now also names its red and green checks (`red`, `green`) and each read failure's normalised lines (`failures[].lines`, from the log signature, at most 20 per check).
- **A fix filed for main.** `flowryn dispatch <project> --kind ship --fixes-main "<what broke>"` appends `main.fix_filed` (`project`, `task`, `title`, `broke`, `by`) in the dispatch's transaction, for a ship dispatched now, queued (`--blocked-by`, `--after`), or started with `--task`. What broke is one line of at most 200 characters. A scout or an ask is refused (`bad_args`). Leader rule 9 and the red `main_ci` item's line name the flag.

They are read as **breaks**, so one incident counts once:

- A red result while no break is open opens a break: one correction, id `e<seq>` of that result's event, source `main-ci` ("main CI red" in the list), with no task.
- Later red results with no green between join that break (an unfixed break seen at a push and again at the nightly is not a repeat). Their failing jobs and tests join its words. It closes at the first green result once every job that went red in it has read green again, so a green push that never ran the red nightly leaves the nightly's break open (a green result from before jobs were named closes it). A break a week old (the corrections window) closes at its next green result whatever jobs it names, so a red job renamed, split or removed by its fix holds its break at most a week.
- A fix filed while a break is open joins it ("fixed by <task>: <title> (<what broke>)"). A fix filed while no break is open, or for a project whose main CI is not read (a live check, a local load test), is a break of its own: id `e<seq>`, source `main-fix` ("fix for main"), its task the fix's.
- A break opened before the list's window is left out, with all that joined it: an earlier list had it.

A break's line reads `main red at <sha8>: <job>: <test>; <test> · <job> …`, with the runner's label (`fail`, `FAIL`, `not ok`, `FAILED`) cut, sanitised and redacted like every correction. For the class check (`repeatedClass`) it is compared by its job and test names and the fix's words, without the words every break says (fix, main, red, failing and the like). Two breaks also match when they share a failing job: the same job broke main twice. So the same test or the same job breaking main twice in a week files the scout within the hour.

When the scout's list holds a break, its brief adds: these are mistakes that got past the merge gate, so ask which check before merge would have caught each class; its enforcer runs on the worker or at the merge gate (a test verify runs, a verify step), never only after landing. `flowryn corrections <project>` lists breaks with source `main-ci` or `main-fix`. A Checks-to-ship entry cites them by their `e<seq>` ids.

`PROTO` 10 → 11: `dispatch` gained `--fixes-main`.

Tests: `test/unit/corrections.test.ts` "a break on main is a correction": two red results naming the same failing test, main green between, file the early scout (one red alone files nothing) and its check is filed as a ship; red results with no green between are one break, and so are two nightly reds with a green push between that never ran the nightly; a red job renamed after its break opened holds it a week, then the next green closes it and a new red opens a new break; and a fix filed while it is open joins it; a fix filed while main is green is its own; two breaks of one job match whatever failed, different jobs with unrelated tests do not; a break opened before the window is left out; a break's words are sanitised and redacted, and an older result with no names still counts. `test/integration/dispatch-mode.test.ts`: `--fixes-main` records its event for a ship dispatched now and queued, `flowryn corrections` shows them, and a scout, an ask, an empty or an over-long value are refused before anything is filed.

## The scout proposes the laws row

Each `## Checks to ship` entry now carries a `Law:` line: the row its ship adds to the table.

```
### Labels are single words
Evidence: g10.1, l1
Enforcer: test
Past mistake: 1a2b3c4
Law: | Labels are single words | test/ui/labels.test.ts | fails at 1a2b3c4 |
A test over every label in ui/.
```

At delivery, `fileChecks` refuses an entry whose row the laws step could not check once the ship lands. That means no `Law:` line, a row without three non-empty cells, an Enforced by that `parseEnforcers` refuses or that names nothing, or a Proven on that names no commit. The cells are split the way the laws step splits them (escaped `\|` and pipes in code spans stay in their cell). The file paths need not exist yet, because the ship creates them. The ship's body carries the row and tells it to add the row, with Enforced by as built and Proven on as proved, in the same change. Verify's laws step then holds the ship to it.

## The learnings sweep, once per project

The weekly pass also files, once per project ever, a learnings sweep. It is a one-phase plan of workflow `corrections`, filed by `daemon (learnings sweep)` (`SWEEP_FILER`) and approved. Its shared brief lists the project's lessons in use: not set aside, newest 150, each marked correction or lesson. A project with no lessons gets none until it has one. The pass reports the sweeps it filed in `swept` on its `corrections.pass` event.

The sweep follows the correct skill's new section "As the learnings sweep". It sorts each lesson as one of:

- law: a rule a check could enforce;
- fact: true, but no rule;
- stale: the code no longer bears it out.

It reports `## Checks to ship` in the same format, where one cited lesson is enough, then `## Stale lessons`, one line each: `- l<N>: why`.

At delivery, `fileChecks` files the laws as ships, with the same refusals and cap of 5. It then puts every listed lesson in exactly one bucket:

- law: a filed ship cites it;
- stale: listed under `## Stale lessons` and not a law (ids not in the list are dropped);
- fact: everything else.

It records them once, as `learnings.swept` (project, plan, law, stale with why, fact). The report-ready item adds "N stale lessons proposed for flowryn unlearn: l3, l9". Flowryn never unlearns a lesson itself; the leader runs `flowryn unlearn` for the ones it agrees with. A run delivers only once, and no project is swept twice, so no lesson's bucket is reported again. A dropped or cancelled sweep is not filed again.

## Re-proving laws weekly

`src/verify/reprove.ts`. Once a week, the upkeep loop runs `reproveProject` for each project that is not removed. It starts after the sync, build and sweep, and not while a restart or cleanup is under way. It runs on past the pass that started it, so later passes (a landed run's kick, the sync and sweep) are not held up by its tests, and no second re-prove starts while one runs. Those passes still build: each project's result is recorded the moment it finishes, so the restart a build brings loses at most the project under way. The daemon's stop aborts it and waits for it. Each project is due a week after its own last result (`lastReproved`, `reproveDue`). A re-prove takes only the projects due, so the next start after a restart re-proves only the ones not done this week. The loop wakes for the oldest project's due time (`reproveDueAt`), so the first pass after this lands runs every project.

1. It reads the head of `origin/<default branch>` in the project's checkout, then the AGENTS.md table at that head. A project with no origin branch, no AGENTS.md or no table is skipped, with the reason.
2. It makes a detached checkout of that head at `<state_dir>/reprove/<project>`, under the repository's worktree lock. It removes the checkout when it is done, whatever happened.
3. The setup: it runs the project's verify steps at HEAD in the checkout, as verify does before its laws step (`setupSteps`). That is the same `verify` list, with no second one, less the review step and the steps with `when_changed`, which a verify of HEAD against itself skips. Each runs with `/bin/sh -c`, as verify runs it, under the step deadline. This is what starts appsec-signal's test Postgres (`make test-changed` needs `pg-test-up`) and installs Flowryn's packages. What the setup leaves is git-ignored, so it stays when the checkout moves to an old commit. An old commit's .gitignore can lack what HEAD's ignores (appsec-signal's 2026-11-12 proof commit had no `/ui/dist/`), so the clean judging by it alone deleted the setup's build and every later law needing it "failed". After a setup that succeeds, the re-prove records what HEAD ignores (`git ls-files -z --others --ignored --exclude-standard --directory`, a wholly ignored directory as one entry) in `<state_dir>/reprove/<project>.keep`, one anchored line per path with its wildcards escaped (`ignorePattern`). Every clean then runs with `git -c core.excludesFile=<keep> clean -ffdq`: a file stays if the visited commit or HEAD's setup ignores it, and test leftovers still go. The file goes with the checkout. If that list cannot be read or written, every law with a command to run is `unrun` ("could not run: the setup's ignored files cannot be listed: …", or "… cannot be recorded: …"), as for a failed setup. Not handled: an old commit that tracks a file inside a setup product removes it on the way back to HEAD; no project does this today. When the project's verify runs its whole test suite, so does the setup: Flowryn's unit and integration tests run once a week here. If a step fails or times out, every law that has a command to run is `unrun`, "could not run: verify step … failed (exit N): <last line>". It is never reported as unproven; the project gets a could-not-run item instead (below). A law with nothing to run is still checked.
4. For each law, at HEAD: each enforcer must still be there, with its names. `verify:` and `hook:` enforcers must still name a step or rule. A test enforcer must pass and must run at least one test.
5. For each commit in Proven on, the checkout goes to that commit and HEAD's enforcer files are laid over it: the test file, or a Go package's `*_test.go` files. Then the same commands run. At least one must fail with tests run.
6. The teardown: after the laws, whatever happened, it runs the project's `release` commands in the checkout (`runRelease`, appsec-signal's `make pg-test-down`). A failed one is logged.

The commands are `planPath`'s argument lists, one per enforcer; the laws step's shared run per package is not used here (docs/notes/2026-11-27-phase-the-laws-ib.md). They run through `runBounded` with the project's verify PATH and the project's step deadline (`verify_step_timeout_min`, else its whole verify timeout). No text from the table reaches a shell.

Each law ends in one of three states:

| state | when |
|---|---|
| proven | it fails at each recorded commit and passes at HEAD |
| holds | it passes at HEAD, but nothing re-proves it at a commit: it runs nothing (a doc, a `verify:` step, a hook rule), or its row says `-` |
| unproven | its enforcer vanished or fails at HEAD; it ran no tests; it timed out; or it passes at its commit ("no longer fails where the mistake was") |
| unrun | it has a command to run, but the setup failed: "could not run", with why |

`recordReproof` appends one `laws.reproved` event per project, as it finishes, whose payload is that project's result. An event from before (one per re-prove, its results under `projects`) still counts for each project it lists. For each project with an unproven law, it opens a `laws_unproven` item (P1, the leader's to act on) listing each such law and why. Each project re-proved first resolves its open `laws_unproven` item, so a project has at most one, from its newest re-prove, and a project whose laws are all proven again has none. A skipped project's item is left as it is. When a project's setup failed (any law `unrun`), its runnable laws were not re-proved, so an `unrun` law that was unproven at the project's previous re-prove keeps that: the event records it under the law's `carried`, with its earlier detail and "(last re-proved at <head>; could not run since)", and the new unproven-laws item lists it beside any law found unproven this week. It is carried each week until the law runs again. The project also gets a `laws_unproven` item (P1) worded "Laws could not be re-proved in <project> (N of M, at <head>): <why the setup failed>; flowryn laws <project>". The project's next such re-prove replaces it, and its next re-prove whose setup succeeded resolves it along with the unproven-laws item. A project that the daemon's stop cuts off mid-way records nothing, so it runs again at the next start.

**An emptied test.** `bun test` on a file with no tests exits 0. So both the re-prove and verify's laws step now read the output (`ranNoTests`: bun's "Ran 0 tests", go's "[no tests to run]" or "[no test files]"). A test enforcer that ran no test fails its law: `bun test t/e.test.ts ran no tests: an emptied test proves nothing`. A merge that empties a law's test is refused by verify. The re-prove reports a law whose test went empty some other way.

Live, 2026-11-27, on this branch against Flowryn's `origin/main`, with real git and bun, in 24 s:

- proven: the 4 laws that name a commit (2f31e53, 7753f46, ce93110, 9b2f521);
- holds: the 7 recorded with `-`.

The checkout was removed afterwards.

## Tests

`test/unit/corrections.test.ts`:

- repeated class: two matching corrections in different tasks file the scout within one pass, while the weekly pass is not due, with one `corrections.class` event and no second scout while it is open;
- not a class: one task's answer and its relay, and unrelated words, file nothing and record nothing;
- a lesson learned again is a class by itself, its scout's entry citing it alone is filed, and the weekly pass counts it as two;
- a scout's list starts where the last one ended;
- a class split by a scout's filing is still seen, the older correction joining the next list, also when a lesson learned again files the scout;
- content words;
- the `Law:` row: its parsing, the three refusals (no line, no commit, no enforcer), and the row carried in the ship's body;
- the sweep: filed once per project, of its lessons in use, approved and a scout, never a second time; each lesson in one bucket, with the event recorded once and the item's note; a report with no law still sorts every lesson; the stale section's parsing.

`test/unit/reprove.test.ts` uses a fixture repository with real git and real `bun test`:

- a law fails at its commit and passes at HEAD (proven); a doc and a `verify:` row hold; the checkout is gone afterwards;
- a law whose test was emptied is reported;
- a weakened test that passes at the mistake's commit too is reported;
- a vanished enforcer and a gone verify step are reported;
- a Go package's test files are laid over the old commit, checked with a stand-in for `go`;
- a missing origin branch, AGENTS.md or table is skipped with why;
- the laws run after the setup: a test that needs the setup's ignored file is proven, and the teardown runs after;
- an old proof commit whose .gitignore lacks a build dir keeps what HEAD's setup built, so the next law still passes; a law's test leftovers not ignored at HEAD are still cleaned; a list that cannot be read makes runnable laws "could not run"; a kept path is one anchored line matching only itself;
- a failed setup makes a runnable law "could not run", never unproven, and the teardown still runs;
- a failed setup keeps the unproven-laws item open and opens a could-not-run item, replaced by the next one; a later clean re-prove resolves both;
- a law found unproven in a week whose setup failed is listed in the unproven-laws item next to the could-not-run item, with every law that was unproven before and could not run since, week after week;
- the setup is the verify steps less the review and `when_changed` steps.

`test/unit/laws.test.ts`: an emptied test fails its law in verify, and a kept test still passes.

`test/unit/upkeep.test.ts`:

- the weekly pass and the class check never run in one pass, and the class check runs at most hourly;
- the re-prove runs once a week, not while busy, with one event per project and an item for an unproven law;
- the re-prove runs on past its pass: a later pass sweeps and builds meanwhile and starts no second one;
- a restart after one project finished re-proves only the other, and nothing more that week;
- each project is due a week after its own last result, and an older whole-run event counts for each project it lists;
- a project's next re-prove replaces its item, and resolves it once its laws are proven.

`test/integration/corrections.test.ts`: its report's check now carries a `Law:` row.
