# Flowryn agent guide

Flowryn runs a fleet of coding agents: a leader (Claude Code or Pi) dispatches workers into git worktrees in Herdr panes, and one daemon, `flowrynd`, keeps state in SQLite. TypeScript on Bun. Claude reads this file through `CLAUDE.md`; Pi reads it directly.

## Commands

```bash
bun install
bun run typecheck                 # tsc --noEmit
npx oxlint                        # lint (not `npm run lint`: a user hook misparses it)
bun run test                      # unit, then integration, in parallel
bun run test:unit                 # or test:integration
bun test test/unit/foo.test.ts    # one file
bun test --changed=origin/main    # only tests your change affects
bun run build                     # dist/flowryn and the dist/flowrynd link
bun run notes                     # index of docs/notes/
fixtures/cleanup-guard/run.sh --impl "bun $PWD/scripts/guard/landed-impl.ts"
fixtures/cleanup-order/run.sh --impl "bun $PWD/scripts/guard/cleanup-impl.ts"
```

- Run tests, spikes and anything that touches Herdr or the daemon socket outside a command sandbox: the suite starts daemons on Unix sockets, uses FSEvents, drives a pty and runs the real tasks-axi 0.2.5. Inside a sandbox, `bun install` needs `BUN_TMPDIR` and `BUN_INSTALL_CACHE_DIR` set to a writable temp directory.
- CI is off for good (docs/v1-status.md "CI is off"). The merge gate is local `flowryn verify`: install, typecheck + oxlint + build, contract checks (`doctor --contracts --verify-only`) when a worker path changed, then unit and integration tests. Its steps are in `src/verify/recommended.ts`.
- Full check before a PR: `bun run typecheck && npx oxlint && bun run test`. A Flowryn worker (`FLOWRYN_TASK_FILE` set) skips it, because `flowryn verify` runs the same checks on its PR.
- Worker paths are `src/**`, `spikes/pi/lib/**`, `scripts/build.sh`, `package.json`, `bun.lock`, `bunfig.toml` and `tsconfig.json`. A change there runs the contract checks; docs, tests and scripts alone do not.
- A cleanup-guard change must pass both fixture sets above before it lands.
- Known load flakes are listed by `flowryn learnings`.

## Before you change things, read

- `docs/design-v3.html`: the design spec. `src/<component>` follows its section 4.
- `docs/m0-verdicts.md`: what each harness, Pi, Herdr and tasks-axi behaviour really does. Read it before you build on any of them.
- `docs/m1-notes.md` to `docs/m5-notes.md`: choices and live results for each milestone. `docs/v1-status.md`: every v1 item with its PR, or why it was not built. `docs/cutover-notes.md`: security limits and follow-ups.
- `docs/notes/`: one file per feature since v1. Search here first for a feature's config keys, verbs and behaviour.

## Design rule

- Deterministic first: build from plain code (rules, state machines, parsers, schemas, templates, timers). Use a model only where judgement or natural language is truly needed, and say why in the design and the PR.

## State and data

- Write `flowryn.db` and call tasks-axi only through the existing paths. Every tasks-axi mutation goes through `recordIntent` in the same transaction as its runtime change. Every database mutation appends an event in its transaction (`src/db/events.ts`).
- The reconciler raises a divergence for any live run whose task is not In flight in the backlog, and the reverse. A test that seeds a run must also seed its task (`seedRun` does both).
- Runs and stages start only through the scheduler's grant (`src/sched/scheduler.ts`). To make one wait, set `runs.stage_state`/`pending_launch` and kick it. Never launch or steer directly. A capacity slot is a `pool_leases` row, released at stage or run end.
- Decisions live in `decisions` (q<N> run-scoped, k<N> standalone). Only `captainChannel`, a chat-answer grant (`takeGrant`, `src/policy/grants.ts`) and, for a review gate's own questions, `lavishAnswer` (`src/lifecycle/decision-verbs.ts`) may record `answered_by = captain`. Known limits are in docs/cutover-notes.md "C1 · Decisions".
- `import_source = legacy:<id>` marks work from the retired cutover import. Nothing writes it any more; the briefing still counts by it.

## Processes and the daemon

- Every external command the daemon runs goes through `runBounded` (`src/runtime/bounded.ts`) or a helper built on it (`runCommand`, `gitRunner`). It provides a process group, a deadline, a bounded drain and an `owned/` record. A cut-off read returns code 124/125, never empty output. Never hand-roll `Bun.spawn` with a pid timer.
- A permission prompt on a busy run holds liveness at `blocked_dialog`. The rules for when it is released are in `src/lifecycle/prompt-wedge.ts` and `src/reconcile/reconciler.ts`. Herdr status `null`/`"unknown"` holds; `"idle"`/`"done"` needs two settled passes.

## Leader, hooks and policy

- Leader and worker hooks share the `flowryn hook` verbs. The caller's token decides the role (a run token means a worker; a leader session token means a leader or a reader, by the lease).
- Bridges decide nothing. Rules go in `src/leader/` or `src/attention/`, never in `src/bridges/`.
- Every verb a leader, reader or leader hook can call declares `scope` on its spec (`src/leader/scope.ts`; a unit test fails without one). List verbs filter with `lensFor`. See docs/notes/2026-10-24-leader-scoping-and-vj.md.
- Toolkit rules (gh-axi, sqlite-axi, treehouse, jira-axi, chrome-devtools-axi, tasks-axi) live in `src/policy/toolkit.ts`, and the shell normalizer in `src/policy/shell.ts`. They are evaluated in the hook process, not the daemon, so a denial holds with the daemon down. A new rule gets a unit case and one deny through the real hook (`test/integration/toolkit.test.ts`), and `src/policy/static.ts` (the static Claude layer) stays in step with it.
- A worker's `$FLOWRYN_BIN` calls run inside the user's Claude Bash sandbox (hooks do not). Per-run settings allow only the daemon socket, the run's spool, report and temp directories, the shared `$FLOWRYN_LOCK_DIR`, and the git-common-dir paths a commit writes. `hooks` and `config` are denied, so a worker never writes git config (no `push -u`). A new path a worker must write gets added in `src/harness/git-access.ts`, `src/harness/claude/adapter.ts` and `src/lifecycle/launcher.ts`.

## Tests

- Tests never reach a real Herdr, harness, Docker, GitHub, no-mistakes daemon or this machine's memory. Test homes get stand-ins: a missing Herdr socket, `claude`/`pi`/`herdr`/`docker`/`no-mistakes`/`lavish-axi`/`quota-axi` fakes, `FLOWRYN_OPENER=record:` and `FLOWRYN_NOTIFY=off`. Reuse the helpers in `test/helpers/` (`fleet-env.ts`, `fake-herdr.ts`, `fake-harness.ts` whose `FAKE:` steps are listed at its top, `fake-github.ts`). Don't build new fakes.
- Anything that launches a daemon in a test calls `requireNotificationsOff` (`src/config/leader.ts`) first.
- `test/integration/contracts-offline.test.ts` runs the real contract suite against fake harnesses. A change to behaviour that suite proves bumps that harness's `CONTRACT_REVISIONS` (`src/contracts/revision.ts`). Docs and unrelated changes never bump it.
- A macOS-only test (launchd, plutil, codesign, Seatbelt, FSEvents) uses `test.skipIf(process.platform !== "darwin")` with the reason in a comment. Never use an early `return`.
- `flowryn approve` and the live board need a real terminal. Drive them through `test/helpers/pty.ts`.
- A GitHub token is only ever sent to GitHub's own API host. All forge calls go through `src/forge` at `[github] api_url`.

## Live runs (Herdr, Claude, Pi)

- Drive Herdr only through `spikes/lib/lab.sh` (`fl-lab-*` sessions), never the default session. Scrub `CLAUDECODE`/`CLAUDE_CODE_*` first (`lab_scrub_env`), or launched harnesses become child sessions of yours.
- Live checks are `flowryn doctor --contracts`, `spikes/run-all.sh [group]`, and `scripts/lab/m2-live.sh` to `v1-live.sh`. They own a `flowryn/contract-<runid>-` branch prefix and clean up by exact name.
- Pi contract tests use the offline scripted model (`spikes/pi/lib/scripted-provider.ts`) and a scratch `PI_CODING_AGENT_DIR`, never a paid model or `~/.pi`. See `spikes/pi/NOTES.md`.

## Docs, versions and merge hotspots

- Docs for new work go in a new `docs/notes/<yyyy-mm-dd>-<task id>.md` (format in `docs/notes/README.md`). A feature's config keys and verbs go there, not in README.md, which changes only for setup and usage a new user follows. Later fixes to the same feature edit that feature's file.
- `docs/m*-notes.md`, `docs/v1-status.md` and `docs/cutover-notes.md` are frozen. Fix them in place, but never add a heading (`test/unit/docs-notes.test.ts` fails).
- Feature PRs never change `VERSION` or the package.json version. A release is its own PR from main (`bun run release <major|minor|patch>`), and a commit that mixes a version change with other files fails `bun test`.
- Bump `PROTO` in the PR that changes the wire format.
- A new migration takes the next number in `MIGRATIONS`. The numbers must run 1..N; renumber yours if another lands first.
- Keep `ERROR_CODES` in alphabetical order (a test checks).
- Workers never rewrite history. Make new commits and `git merge origin/main`; never amend, rebase or force-push.

## Rules and their checks

A correction made twice becomes a check (the correct skill; docs/notes/2026-11-22-phase-corrections-become-7t.md). Add its row here. Verify's laws step checks every row (docs/notes/2026-11-27-phase-the-laws-ib.md): Enforced by names a test it runs, a file with the names it must hold, `verify: <step>` or `hook: <rule>`; a new row's Proven on names the commit it fails at. Laws for every project are built into the hook or written in `~/.flowryn/laws.md` (docs/notes/2026-11-27-phase-global-laws-iq.md); `flowryn laws <project>` lists both.

| Rule | Enforced by | Proven on |
|---|---|---|
| Every verb a leader reaches declares `scope` | test/unit/leader-scope.test.ts | - |
| `ERROR_CODES` in alphabetical order | test/unit/basics.test.ts | - |
| Migrations run 1..N | test/unit/db.test.ts | - |
| No version change mixed with other files | test/unit/release.test.ts | - |
| A no_ci project's no-checks CI wait is answered accept-without-ci by Flowryn (a policy answer), never asked of the user; with CI or any check the leader decides, but only the user skips CI | test/unit/ci-wait.test.ts; test/unit/decisions-policy.test.ts | fails at 538cace1, passes at HEAD |
| The leader decides what can be undone: scope and product findings, an unreadable gate, review questions outside the user's own reviews; data loss, credentials, security, outward acts, sensitive tasks and CI gates stay the user's | test/unit/decisions-policy.test.ts; test/unit/prompts-that-keep.test.ts; test/unit/gate-questions.test.ts | fails at d93f4129, passes at HEAD |
| Frozen docs gain no heading; notes files well formed | test/unit/docs-notes.test.ts | - |
| Toolkit rules (gh-axi, sqlite-axi, ...) | the hook, src/policy/toolkit.ts; test/integration/toolkit.test.ts | - |
| Leader skill under 6,000 characters | test/unit/prompts-that-keep.test.ts | - |
| An open q<N>'s item cannot be dismissed | test/unit/dismiss-open-question.test.ts | fails at 7753f46, passes at HEAD |
| Every law names an enforcer verify runs or confirms; a new law names its commit | test/unit/laws.test.ts | fails at ce93110, passes at HEAD |
| A worker cannot end its turn while its own background Bash job runs (bounded: its end, the 60 min cap, refusals per turn end) | test/unit/background-hold.test.ts | fails at a01bd23, passes at HEAD |
| A no-mistakes run is judged against the validation cap once, at its first sighting (no P1 for one still in its ci step after a send-back) | test/unit/validation-outside-cap.test.ts | fails at 6aa5659, passes at HEAD |
| Global laws are hook refusals: rebase, force-push, tag moves and non-vX.Y.Z tags, `.remember/` in a push, a worker on port 8081, writing the laws file | test/unit/global-laws.test.ts | fails at 9b2f521, passes at HEAD |
| A change to the hook's rules is replayed over the commands workers really ran; its note names the rules that changed (`Replay: <rule>`) | scripts/replay-hooks.ts, a verify step on `src/policy/**`; test/unit/replay-hooks.test.ts | new at HEAD: d93f4129 has no such script |
| A task verify's (manual or auto-merge) lone failing test is rerun alone before it is reported red | test/unit/verify-route.test.ts | fails at a28b7d2, passes at HEAD |
| A config.toml edit reaches the daemon | test/integration/toolkit.test.ts; hook: config-reload | fails at 37dedb3, passes at HEAD |
| Cancelling a plan phase whose work is on main is refused | test/unit/cancel-landed-phase.test.ts | fails at 37dedb3, passes at HEAD |
| While the user is away, a user-kept design review or a verifier's escalated gate is the leader's to decide | test/unit/design-gate-user.test.ts | fails at 9d74aea, passes at HEAD |
| Under any away but the automatic one (the leader's own included) beside a grant covering the run, the leader's reasoned pass of a design review passes on `autonomous`; a refusal names its failed check | test/unit/design-gate-user.test.ts `g3593`; test/integration/design-gate-away.test.ts | fails at 7cf5858b, passes at HEAD |
| No Lavish page opens while the user is away (`flowryn away` on): a leader uses a private claude.ai artifact, a worker hands the page to its leader | hook: review-page-away; test/unit/toolkit.test.ts; test/integration/toolkit.test.ts | fails at 9d74aea, passes at HEAD |
| A leader cannot mark a yolo project's task sensitive | test/unit/policy.test.ts | fails at 9d74aea, passes at HEAD |
| The built-in `fix` workflow reviews before ship: a send-back maintainability panel; a major finding goes back to build | test/unit/workflows.test.ts; test/unit/panel.test.ts | fails at fc1d4ad, passes at HEAD |
| A PR whose only red checks are main's shared failure is held until the fix lands, not sent back | test/unit/shared-failures.test.ts | fails at 4f6ec90, passes at HEAD |
| A leader's loop wake-up (ScheduleWakeup) is exactly `[leader] wake_seconds` (default 270); `stop: true` is always allowed | test/unit/leader-wake-cadence.test.ts | fails at f96b886, passes at HEAD |
| A leader with work in flight or ready and no loop armed is asked for the loop at Stop, once a turn; silent after `stop: true` this conversation | test/unit/leader-loop-armed.test.ts | fails at 77c2d1d, passes at HEAD |
| A direct PR on a main moved since its last green run merges only after its `merge_verify` check passed on the merge with today's main | test/unit/merge-check.test.ts | fails at 86f9765, passes at HEAD |
| A task without a mode override delivers by its project's mode now: `deliver --local` is refused in a direct-PR project | test/integration/dispatch-mode.test.ts | fails at a28b7d2, passes at HEAD |
| A Claude leader's known-safe Bash call (reads and ff-only git in known folders) is answered allow by its hook, never left to a prompt; a read-only line that cds outside them is denied with its fix | hook: leader-prompt; test/unit/leader-prompt.test.ts | fails at a28b7d2, passes at HEAD |
| A no-mistakes gate parked in no-mistakes' real status shape (`status: running` with `awaiting_agent` and a `gate:` block) reads as parked, so rules and the finding table judge it | test/unit/nomistakes-rules.test.ts | fails at 06e3ff3f, passes at HEAD |
| While away, a Claude leader's lone reasoned `flowryn gate pass <task> --gate-id g<N> --rationale` is answered allow by its hook once the daemon did not ask; at the Mac, without a grant or in any other shape it still asks | test/unit/leader-prompt.test.ts; test/integration/design-gate-away.test.ts | fails at 4ae709b, passes at HEAD |
| A Claude worker's `rm` whose target expands and is not led by `${NAME:?}` is refused with its fix, before Claude's removal dialog asks | hook: rm-target; test/unit/toolkit.test.ts `rule: rm-target`; test/integration/toolkit.test.ts | fails at 9015e480, passes at HEAD |
| A gh-axi or jira-axi post whose text (any flag value, or a body file the hook can read) holds an em dash or a spaced en dash is refused, for leaders and workers | hook: em-dash; test/unit/toolkit.test.ts; test/integration/toolkit.test.ts | fails at 0fe7a0b4, passes at HEAD |
| A worker keeps its run's own chrome-devtools-axi session (set at launch): setting, unsetting or clearing `CHROME_DEVTOOLS_AXI_SESSION` is refused, so the reaper stops its browser with the run | hook: browser-session; test/unit/toolkit.test.ts `rule: browser-session`; test/integration/toolkit.test.ts | fails at 22ec8d06, passes at HEAD |
| A delivered head that adds or changes `.claude/SESSION.md` is refused (`deliver` names the file and `git rm --cached`) | test/unit/session-handoff-delivery.test.ts | fails at 7eee8f2c, passes at HEAD |
| The Herdr panel shows when its last read failed, outwaits the CLI's reply limit and refreshes when its window returns | test/unit/herdr-panel.test.ts | fails at 4192a4f4, passes at HEAD |

## Maintaining this file

- Keep only what almost every session needs and cannot learn from the code. Point to the authoritative file instead of restating it.
- Keep each bullet to one or two lines. Edit or prune an existing bullet instead of adding a near-duplicate. Stay well under 200 lines.
- A rule that must never be broken belongs in a test or hook, with a one-line pointer here and a row in the table above.
