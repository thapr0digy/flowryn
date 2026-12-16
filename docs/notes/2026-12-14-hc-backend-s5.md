# Workers on herdr-core (hc backend)

- Status: done
- Open: the ask→blocked status proof (spike x02) is not a contract step
- Config: `[workers] terminal`, `[hc] socket`

Plan p365, phase 3. A second terminal host behind the `TerminalRuntime` seam (docs/notes/2026-12-14-terminalruntime-seam-sb.md): herdr-core, `hc` 0.1.23, protocol generation 1. Workers run there when `[workers] terminal = "hc"`. The default stays `"herdr"`. Since phase 5 a leader can run in an hc terminal too (docs/notes/2026-12-14-leader-on-hc-sn.md). The feasibility work is in docs/notes/2026-12-14-herdr-core-go-j2.md. It is all plain code: a JSON-RPC client, a state mapping and a few rules, with no model call.

## Config

```toml
[workers]
terminal = "hc"            # "herdr" (default) or "hc"

[hc]
socket = "/tmp/flhc.x/run/herdr-core/fl-lab-hc-x.sock"   # optional; absolute
```

- `[hc] socket` is unset by default. Flowryn then uses the user's default core, where hc puts it: `$XDG_RUNTIME_DIR/herdr-core/default.sock` when `XDG_RUNTIME_DIR` is set, else `$XDG_STATE_HOME/herdr-core/default/default.sock`, or `~/.local/state/herdr-core/default/default.sock` when `XDG_STATE_HOME` is unset too (launchd sets neither).
- The notifier stays on Herdr. Since phase 5 the rewake and leader keys reach a leader on either host (docs/notes/2026-12-14-leader-on-hc-sn.md). Since phase 4 the daemon keeps one runtime per host in use (`TerminalHosts`), and a project can choose its own host (docs/notes/2026-12-14-opt-in-live-db.md).

## Behaviour

- **No core start** (spike finding 2). The daemon never runs the `hc` CLI, because any CLI call starts a stopped core. It only connects to the socket. A socket that does not answer is `unreachable`.
- **Allow-lists.** `HcClient` (`src/runtime/hc/client.ts`) can send only `hello`, `terminal.{run,list,get,label,read,send,interrupt,kill,rm}` and `events.subscribe`. It acts only on terminals named `flowryn-*`, and lists and subscribes only to `flowryn=worker`. Anything else is refused with `method_refused` before a byte is sent. So it cannot stop or restart the user's core.
- **Generation pin.** `hello {generation: 1}` is sent on ping and on every subscription. Any other generation is `unsupported_generation`, which the daemon handles like unreachable.
- **Launch.** `openWorkspace` reserves a name and calls nothing. `startAgent` makes the one `terminal.run` call, with `argv = [pane-shell, --exec, kind, ...args]`, `keep: false` (finding 6), `no_parent`, `no_notify`, 200×50, and the labels `flowryn=worker`, `flowryn_run=<run>`, `herdr.space=flowryn` and `herdr.tab=<task>`.
  - The launcher's env goes only in `terminal.run`'s env (findings 1, 10), and no leader token is ever in it.
  - The pane shell's new exec mode (`pane-shell --exec <kind> <args>`; without `--exec` first it ignores its arguments, so a Herdr pane started with `-l` is still an interactive `/bin/sh`) applies `FLOWRYN_UNSET`, restores `SHELL`, drops `ENV`/`BASH_ENV`, then `exec`s. The harness keeps the pid, so the terminal's foreground is the harness.
- **Names.** Terminal names are `flowryn-<task slug, ≤12>-<8 base36 ms><2 counter>`. hc refuses names over 32 characters, which the live terminal suite found.
- **Reads.**
  - A finished or missing terminal reads as no processes, so the existing harness-gone rule applies unchanged. `PaneProcesses.shellPid` is `null` on hc, where no shell sits in front.
  - Status `error`/`null` reads as null and holds, like Herdr's `unknown`.
- **Events** (finding 4). Each subscription starts with the snapshot. Its `seq` must rise, and `seq` is never compared across subscriptions. The watcher resubscribes and reconciles every run on any close: stream end, `missed`, 45 s of heartbeat silence or a seq fault.
- **Other host.** On hc a run's `herdr_session` is `hc:<socket>`. Since phase 4 every read, steer and close of a run goes through the host it was recorded on (`TerminalHosts.lookup`, `src/runtime/terminal-backend.ts`), so flipping `[workers] terminal` moves only new launches and live runs finish where they are. See docs/notes/2026-12-14-opt-in-live-db.md.
- **Toolkit rule `hc`** (finding 3). A worker's `hc` (any subcommand, any path, behind `env`, `cd &&` or `bash -c`) is refused in the hook, with the guidance to ask the leader. The static Claude layer denies `Bash(hc *)` for workers. A leader keeps `hc`.
- **Doctor.** With `terminal = "hc"`, doctor's `hc` check sends `hello` on the socket and reports the version and generation. The `herdr` check stays; once no project runs on Herdr it says only a leader in a Herdr pane needs it.

## Contract checks

`flowryn doctor --contracts --verify-only --hc-socket <lab socket> [--harness claude|pi]`. Run it through `spikes/hc/contracts.sh [claude|pi]`, which starts a scratch core with `spikes/lib/hc-lab.sh` (`hc_lab_socket` prints its socket).

- **Terminal suite** (`src/contracts/terminal-suite.ts`): `generation`, `env and cwd`, `exit events`, `holder gone`, `core restart`. These redo spike proofs 3–6 through `HcClient`/`HcRuntime`.
  - It refuses any socket that is not `/tmp/flhc.*/run/herdr-core/fl-lab-hc-*.sock`.
  - Its lab-only actions (killing a holder, `hc server restart`) go through `runBounded`. The `hc` binary comes from `PATH`.
  - `--hc-socket` without `--harness` runs this suite only.
- **Harness suite on hc.** With `--harness`, the scratch daemon runs on `[workers] terminal = "hc"`. On hc the suite gains a `host status` step after `busy`: hc's own status reads `working` for the worker's terminal. With Pi's offline scripted model this is the proof of Pi's status reports. Owned cleanup and evidence reads go through the run's host (`runtimeAt`).
- `--hc-socket` is verify-only for you: a lab pass never records the gate. Requiring a pass on the active terminal is phase 4.
- **The automatic check runs where workers run (2026-12-16).** With `[workers] terminal = "hc"`, the daemon's automatic check waits on herdr-core, not Herdr (it used to wait for a Herdr socket hc setups never have), and passes `--hc-socket <its core>` to `doctor --contracts --for-daemon`, so the harness suite runs on that core and its pass records the gate. The terminal suite (it restarts its core) never runs on that path. Herdr's socket is optional there.
- `CONTRACT_REVISIONS` is now claude 16, pi 10, because both harnesses' launch path and suite change on hc.

## Live results (hc 0.1.23, scratch cores)

- Build assumptions:
  - A1: the socket takes newline JSON-RPC without framing.
  - A2: an unknown terminal is `not_found`; killing a finished terminal is not an error; a send to a blocked program without `force` is refused.
  - A3: caller-chosen names are accepted and a live duplicate is refused.
  - A4: `terminal.read` returns soft-wrapped lines unwrapped.
  - A5: exec mode keeps the pid.
- Terminal suite: 5/5 ok. Generation 2 was refused. An odd value and a cwd with a space arrived exact. Exit 7 read `finished {exited, 7}`, then `removed`. A killed holder finished the terminal `holder_lost`. After `hc server restart` the stream closed, a new subscription started from the snapshot and the program's pid lived on.
- Pi's harness suite on hc (offline scripted model): 14/14 ok. `host status` read hc's `working` for the worker's terminal. Busy delivery, idle wake, urgent, interrupt, exit, resume, deliver and ask all passed through `terminal.run` and the pane shell's exec mode.
- Claude's harness suite on hc (the user's sign-in): 15/15 ok, with `host status` reading `working`.

## Tests

- `test/unit/hc.test.ts`: client refusals, error mapping, generation pin, snapshot-first seq protocol, `missed`, silence, core-restart resubscribe, the runtime's launch params, names, reads and `typeLine`.
- `test/unit/terminal-suite.test.ts`: where the suite may run, and the suite against the fake.
- `test/integration/hc-worker.test.ts`: a scout on hc delivers and is cleaned; a lost holder resumes in a new terminal; a core restart resubscribes and the worker carries on.
- `test/unit/toolkit.test.ts` `rule: hc`, one deny through the real hook in `test/integration/toolkit.test.ts`, `test/unit/static-layers.test.ts`, the other-host case in `test/unit/reconciler.test.ts`, and host choice and endpoints in `test/unit/runtime.test.ts`.
- The test fake (`test/helpers/fake-herdr.ts`, `dialect: "hc"`) speaks herdr-core's API: JSON-RPC, events with seq, heartbeats, `restartCore()`, `loseHolder()` and hc's name rule. Fleets take `terminal: "hc"` (`test/helpers/fleet-env.ts`).

## Choices and deviations

- The terminal name uses the task-id slug rather than the run id: Herdr.app groups by task, and `flowryn_run` carries the run.
- The design's `claude-status` and `pi-status` terminal steps became the `host status` step inside the harness suites. Spike x02 (ask→blocked within 1.5 s, interrupt→idle) is not a contract step: it needs a paid model and a permission dialog the suite does not stage. Its live result stands in docs/notes/2026-12-14-herdr-core-go-j2.md.
- `hc` is not a `[tools]` key. Only lab runs use the CLI, and they take it from `PATH`.
