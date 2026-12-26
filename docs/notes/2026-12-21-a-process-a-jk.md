# Stop the processes a run leaves behind

- Status: done
- Open: noticing a run's orphans during a live stage (a steer, never a kill) and a `flowryn reap <task>` verb are follow-ups, not built

A process a worker's Bash call leaves running after the call ends (a backgrounded load generator, a dev server, a test daemon) no longer outlives the worker's stage. On 2026-12-21, 15 orphaned `yes` processes from a stress loop burned about 15 cores for 45 minutes; the host check held every grant in the fleet that whole time, and nothing noticed them.

## When

- **Stage end.** After a `stage.done` or `stage.delivered` event commits, the daemon's stage reaper (`src/lifecycle/stage-reap.ts`) reaps that run. It is kicked after every committed mutation verb (`src/api/gateway.ts`) and on every steady pass, as a backstop for stage ends the daemon itself records. It follows the event log from the highest seq at daemon start. A stage end missed while the daemon was down is caught by the next stage end, or by the cleanup. Reaps run one at a time, in event order, and never block the verb's reply.
- **Run end.** A `run.cancelled` or `run.failed` event is reaped the same way, so a cancelled or failed run's leftovers stop at once, not at the later cleanup. The record says `at: "run_end"` with the run's last stage.
- **Cleanup.** `runCleanup`'s existing reap step (`src/policy/cleanup.ts`) scans the run's processes together with today's cwd-under-the-worktree set (`CleanupRequest.marker`). The fixtures pass no marker and keep the old behaviour. A process of the run that survives every pass refuses the cleanup, as a cwd survivor does (`survivors`).

## What is the run's

Reaping is a kill, so the match must be positive proof of ownership, never a name or a CPU figure (`src/policy/reap.ts`, `reapRun`):

1. **A readable environment decides.** The launcher puts `FLOWRYN_RUN=<run id>` in every worker pane's environment. Every Bash call, and everything those calls start, inherits it, even after a double fork or `setsid`. Flowryn's own long-lived processes drop it: a leader, the restart check, and every command the daemon runs (`scrubbedEnv`). The block is read from the kernel as separate strings (`src/runtime/proc-env.ts`; macOS sysctl `KERN_PROCARGS2` through bun:ffi, Linux `/proc`), never from `ps eww`/`ps -E`. Those print argv and the environment joined by spaces, so a leader running `rg FLOWRYN_RUN=r01…` would read as marked. Another user's processes are unreadable and never match. Run ids are ULIDs, so one run's marker never equals another's.
2. **A withheld environment.** macOS returns an Apple platform binary's arguments but none of its environment. This covers `/usr/bin/yes`, `/bin/sleep`, `sh`, `bash`, `zsh` and `perl`: the incident's own processes. Such a process is decided by its nearest ancestor with a readable environment. A leader's shell sitting in a worker's worktree is under the leader's unmarked Claude, so it is not the run's.
3. **An orphan with none.** When no ancestor has a readable environment (its parent is launchd), the process is the run's only if its cwd is in the run's worktree or temp directory **and** it has no controlling terminal. A person's terminal session is never matched, and Claude runs every Bash call without a terminal. cwd and terminal are read with `proc_pidinfo`, with no external command. The cwd is compared as the kernel gives it (already resolved) and never real-pathed: that opens the folder, and opening another app's container (`~/Library/Containers/*/Data`) blocks in the kernel. Until 2026-12-26 this froze the daemon at a stage's end, and failed the contract suite's last step. This proof is not used once the run's worktree has gone back to its pool.

A cwd alone (today's cleanup scan) was not made the proof at stage end. A pool worktree is reused by the next run, a person can cd into one, and a process can chdir out. Recording a process group per Bash call would need Flowryn to own how Claude runs Bash, and a double fork escapes the group anyway.

## What is spared

Spare rules only ever reduce what is signalled:

- The daemon, its ancestors and its descendants.
- At a stage's end: the run's live harness (its recorded pid and start time, checked first), the harness's descendants (the current turn's tools, including the `flowryn stage …` call itself) and its ancestors (the pane shell, Herdr).
- Shared helpers and what they start. These are programs the toolkit starts on first use and every session then shares, so they carry whichever worker's marker started them: lavish-axi, the chrome-devtools-axi bridges, no-mistakes, Herdr, treehouse, docker, and Docker's Lima VM (`limactl`, colima). A helper is found by program path: an installed node package's directory (its script argument lies under it), a macOS app bundle, or one exact executable. Each is resolved from `[tools]` or PATH (`machineHelpers`). An orphan running from the same app bundle as a spared helper process is spared with it: Chrome's crash handler double-forks out of the bridge's tree. The exception is a chrome-devtools-axi bridge whose environment holds `CHROME_DEVTOOLS_AXI_SESSION=flowryn-<run id>`. That is the run's own browser session (the qa and verify skills use exactly that session), so it is reaped. On 2026-12-21 the live process table had the shared Lavish server, five chrome-devtools-axi bridges and the Lima host agent all carrying workers' markers. The Lavish server and the Lima agent also had their cwd in a worktree, which today's cleanup scan alone would have killed.
- A process with a live descendant that is not the run's: it serves someone else.
- At a stage's end: anything started in or after the second the stage ended (ps start times are whole seconds), so nothing the next stage starts is touched. Also anything whose start time ps cannot read.

## How

The same loop serves both scans. SIGTERM goes to the whole process group when every live member of the group is a target, and otherwise pid by pid. After `[cleanup] reap_grace_ms`, SIGKILL goes only to a target that is still the same process (pid and start time). This repeats for up to `[cleanup] reap_passes`. No new config key, verb or migration.

## The record

- `run.reaped`: one per reap that stopped or left something, appended in its own transaction at a stage's or run's end, or in the cleanup's transaction. Payload: `{ at: "stage_end" | "run_end" | "cleanup", stage, processes: [{pid, pgid, command}], processes_more, signal, survivors, spared: [{pid, command, why}], spared_more }`. `command` is the program's base name only, never its arguments or environment, which can hold a token. Each list holds at most 50 entries.
- `run.reap_failed`: `{ at, stage, reason: "ps_unavailable" | "unsupported", detail }`. If ps cannot answer or cannot verify the harness, nothing is signalled. `unsupported` is recorded once per run, on a platform with no kernel reader.
- `flowryn show <task>` has a `reaped` field: the run's last three, one line each, e.g. `4m ago, end of stage build: stopped 15 (yes x15); 0 left; spared 1 (shared helper (lavish_axi))`.

## Tests

`test/unit/ps-unknown.test.ts` covers the brief's case on real processes (macOS). A detached orphan carrying the run's marker, outside its folders, and a platform `/bin/sleep` orphan in its worktree are both stopped and recorded. An unmarked orphan with a readable environment in the worktree, and a withheld one elsewhere, are untouched. Injected process tables cover each proof and spare rule: argv versus environment, a withheld environment, the harness tree at stage end versus cleanup, start time, group versus pid signalling, helpers and the run's own browser, serving another process. Further tests cover ps failing at a stage end (`run.reap_failed`, nothing signalled), a `run.cancelled` or `run.failed` event reaping the run's marked process with `at: "run_end"`, the KERN_PROCARGS2 parser, and the kernel readers' assumptions on a live child. `test/unit/policy.test.ts` checks that a cleanup with the marker reaps a marked orphan outside the worktree. `test/unit/show-full.test.ts` checks the `reaped` field. Both cleanup fixture sets pass. A dry run against this machine's live table, with signals recorded and not sent, picked out one run's orphaned qa dev instance and a fixture's leaked `sleep`, and spared every shared helper.
