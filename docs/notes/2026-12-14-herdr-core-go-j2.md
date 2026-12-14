# herdr-core go/no-go spike (phase 1 of moving workers onto hc)

- Status: done
- Open: the user has not yet confirmed the test terminal appeared in Herdr.app (rerun `HC_SPIKE_HOLD=120 spikes/hc/x07-default-core.sh` while watching); Pi status not proved live (docs only, from run-flowryn-s-83)

Phase 1 of the plan in the feasibility report (`~/.flowryn/data/run-flowryn-s-83/report.md`): prove live, on hc 0.1.23, the behaviours Flowryn's workers depend on before building the hc backend. Shell spikes under `spikes/hc/`, each in its own scratch core; no change under `src/`. Plain code judges every proof from the core's event log and hook probes; Claude is only the subject.

**Verdict: GO.** All six scratch-core proofs pass, and the default-core check passed on the hc side. The findings below are inputs to phase 3 (hc backend), none blocks it.

## How to rerun

```sh
spikes/hc/run.sh            # x01..x06, one scratch core each; PASS / FAIL / INCONCLUSIVE per proof
spikes/hc/run.sh x02 x05    # some of them
HC_SPIKE_HOLD=120 spikes/hc/x07-default-core.sh   # the user's default core: only with the user's OK
```

Run outside a command sandbox (the spikes start cores, Claude, and signal the scratch core's processes). Each run's logs are in `spikes/.runs/<id>/` (`hc-events.jsonl`, `events.jsonl` from the hook probe), verdicts in `spikes/.runs/results/<id>.json`. The Claude proofs need a checkout Claude Code already trusts, as the M0 spikes do.

`spikes/lib/hc-lab.sh` makes the scratch core: `HC_SESSION=fl-lab-hc-<id>` with `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `XDG_RUNTIME_DIR` under a fresh `/tmp/flhc.XXXXXX`, `notes = false`, from an environment scrubbed of `CLAUDECODE`, `CLAUDE_*`, `HERDR_ENV`, `HERDR_PANE_ID`, `HERDR_TAB_ID`, `HERDR_WORKSPACE_ID`, `HERDR_SOCKET_PATH`, `FM_TASK_ID`, `FLOWRYN_*` (but `FLOWRYN_NOTIFY`) and `HC_*`. Every hc call goes through `hc_lab`, which refuses unless that session and those folders are set. On exit it kills every terminal, waits for them to finish, stops the core and removes the folder.

## Results (2026-12-14, hc 0.1.23 protocol generation 1, Claude Code 2.1.346)

Each proof passed on its own, then again in one `spikes/hc/run.sh` run (11:43 to 11:49, all six PASS, about 6 minutes).

| Proof | Spike | Claim | Method | Verdict | Evidence |
|---|---|---|---|---|---|
| 1 | [`x01-long-tool`](../../spikes/hc/x01-long-tool.sh) | A Bash call running over 2 min never reads `blocked`; an interrupt stops a long tool (c12 case c, c04) | Sonnet, bypassPermissions, `CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS=270000` as workers get it, runs `perl -e 'sleep 150'` with timeout 600000; PreToolUse/PostToolUse probes time it; the status in effect when it starts and every status event in the window are checked. Then `hc interrupt` 5 s into a second `perl -e 'sleep 120'`. | **confirmed** | The tool ran 150.4 s. Status read `working` (msg "Running perl -e 'sleep 150'; echo slept") from before the tool started, and no status event at all arrived during it: no `blocked`, no `idle`. Then `done`. c04: `hc interrupt` 5 s into the second tool returned `{key: esc, outcome: stopped}`, then status `idle`. A first run that asked for `sleep 150` read `inconclusive`: Claude's own guard refused it before any hook (finding 9). |
| 2 | [`x02-ask-blocked`](../../spikes/hc/x02-ask-blocked.sh) | A PreToolUse hook `ask` reads `blocked` within about 1.5 s (c12 case a, c13); a finished turn reads done or idle (c04) | Haiku, bypassPermissions; the hook answers `ask` for `echo flowryn-ask-probe` only (never answered). Latency = the blocked event's own `status_ms` minus the probe's time. A second session answers one short prompt. | **confirmed** | Blocked 31 ms after the PreToolUse probe (54 ms on the full rerun): `{state: blocked, kind: permission, msg: "approve Bash: echo flowryn-ask-probe"}`, dialog on screen. Statuses idle, working, working, blocked. Finished turn: idle, working, done, `turn` 1. |
| 3 | [`x03-exit-events`](../../spikes/hc/x03-exit-events.sh) | Harness exit and terminal close are events, in seq order, with their data (h02) | One event log: a program exiting 7, `sleep 600` then `hc kill`, Claude then `/exit` typed with `hc send`; `hc rm` on each. | **confirmed** | Each terminal ran created, finished, removed. Exit 7: `{reason: exited, exit_code: 7}`. Kill: `{reason: killed, exit_code: null, signal: 1}`. Claude `/exit`: `{reason: exited, exit_code: 0}`. Every `seq` in the log strictly increasing. |
| 4 | [`x04-env-cwd-sandbox`](../../spikes/hc/x04-env-cwd-sandbox.sh) | Env and cwd arrive exactly; a worker's per-run settings and sandbox still work, with no new paths (h04, h06) | `terminal.run` through the API, cwd with a space, env values with spaces, `=`, quotes, `$HOME` and backticks. Then Sonnet with a per-run settings file in the adapter's shape (hook + `sandbox.filesystem.allowWrite`, sandbox on, unsandboxed retries off) told to touch a file inside the allowed folder and one in `~/Library/Caches`. | **confirmed** | cwd (`pwd -P`), `FLOWRYN_RUN_ID` and the odd value byte-exact; labels round-trip. The hook fired for both commands; the inside file was written; the outside one was refused ("Operation not permitted") and not retried; status reports kept arriving (idle, working, working, done). |
| 5 | [`x05-crash-recovery`](../../spikes/hc/x05-crash-recovery.sh) | What comes back after `hc server restart`, a killed core, a killed holder; how Flowryn reads "harness gone" | Haiku Claude started with `keep` and `FLOWRYN_RUN_ID`, plus a plain `sleep 600` without keep. a: `hc server restart`. b: `kill -9` the core. c: `kill -9` the holder. Only processes holding the scratch folder are signalled. | **confirmed** | a and b: both terminals live with the same pids; the core got a new pid (the next hc call starts it after a kill). c: the plain one `finished {reason: holder_lost}`; the kept one went `lost` → `restarted` with foreground `/bin/zsh -l`, not claude, and that shell still had `FLOWRYN_RUN_ID=r-spike-x05`. Event `seq` restarted from 0 after a restart and after a core kill. |
| 6 | [`x06-generation`](../../spikes/hc/x06-generation.sh) | The protocol pin: read `hello.generation`; how a mismatch looks | `hello` with no generation, with 1, with 2. | **confirmed** | `generation: 1`, features `framed, attach, events, status, shell, resize_notifications, automatic_input, restart_environment, put_chunks`. Generation 2 (and 0): `{code: -32000, message: "protocol generation 2 not supported", data: {kind: "unsupported_generation", hint: "this core speaks generation 1"}}`. A call with no `hello` at all is still served. |
| 7 | [`x07-default-core`](../../spikes/hc/x07-default-core.sh) | A labelled terminal in the user's default core is listed with its labels and shows in Herdr.app | Once, approved by the user 2026-12-14: `hc run --bg --no-parent --no-notify` of `sh -c 'echo flowryn spike; sleep 600'` labelled `herdr.space=flowryn-spike`, `herdr.tab=herdr-core-go-j2`, `flowryn_run=spike`; held 20 s; then `hc kill` + `hc rm` of that address. Refuses if the default core is not already running. | **confirmed** on the hc side; Herdr.app not yet confirmed by the user | t2 `flowryn-spike-j2` listed by both labels, screen showed `flowryn spike`, gone from `hc ls --all` after kill + rm. Nothing else in the core touched. The leader was asked (report i10813) to ask the user whether it appeared. The keep re-read (adoption sign) was added to the script after this run and has not run live. |

## Findings for phase 3 (hc backend)

1. **A core copies the environment of the shell that starts it into every terminal.** A scratch core started from a worker's shell put that worker's `FLOWRYN_TOKEN` in every terminal. The default core is started by Herdr.app with the login environment, so Flowryn never starts a core itself, and its backend passes every value a worker needs in `terminal.run`'s `env`.
2. **Any hc call starts a stopped core** (`hc server status` included). The backend must check the default socket answers before calling hc (x07 does this with a plain socket connect), or it can start a second-class core from the daemon's environment.
3. **`HC_TERMINAL_SOCKET` cannot be blanked.** An empty override arrives as the real socket path; hc sets `HC_SESSION`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET` and `HC_SCOPE` itself. A worker without Claude's sandbox can drive any terminal in the user's core with `hc`. Phase 3: a toolkit rule refusing `hc` (and `hc connect`) to workers, since the sandbox only covers users who run it.
4. **`seq` is per core process.** It restarts from 0 after `hc server restart` and after a core crash, and the event stream ends. The watcher must resubscribe when the stream ends, take the new snapshot as the truth, and never compare `seq` across subscriptions.
5. **Status mapping holds:** a long direct-program tool stays `working`; a hook `ask` is `blocked {kind: permission}` in tens of ms; turn end is `done` with `turn` advanced. Herdr's prompt-wedge, liveness and idle-carry rules carry over word for word.
6. **"Harness gone" rule:** state `live` and foreground argv[0] basename not the harness (`claude`/`pi`), or a `lost`/`restarted` event on the run's terminal. A kept terminal comes back as `/bin/zsh -l` with the run's env (hc keeps API env overrides; Herdr 0.9.5 did not). The backend should launch workers without `keep` unless it wants Herdr.app adoption, then kill + rm the kept shell and resume in a new terminal.
7. **Claude inherits the core's `XDG_STATE_HOME`** and writes `claude/locks` there. Harmless in the default core (the login's value), but scratch cores must let terminals finish before removing their folders (`hc_lab_on_exit` does).
8. **Unix socket paths are capped at 103 bytes** and hc puts the session name twice in the holder socket path: lab sessions need a short root (`/tmp/flhc.*`) and a short name.
9. **Claude's own sleep guard** refuses a foreground `sleep N` before hooks run (as c17 found); spikes use `perl -e 'sleep N'`.
10. **`hc run` (the CLI) does not forward the caller's own environment** to the program: only the core's environment plus `--` arguments. Only the API's `env` reaches a terminal.
11. macOS asked for no permission (TCC) during these runs.

## Choices

- Shell, not TypeScript: the M0 spikes are shell with shared helpers (`lab.sh`, `claude.sh`, `probe-hook.sh`), reused here; `hc-lab.sh` adds only core provisioning and hc calls. No typecheck surface added.
- Claude runs with the user's own sign-in and `--setting-sources user` plus a per-proof `--settings` file (the M0 convention); only the hc core is scratch. A separate Claude home would need a second sign-in.
- A proof that cannot show the subject did the thing (the hook never saw the command) reads `inconclusive`, never pass.
- Sonnet where Claude must choose to run a long or sandboxed command (as c12 chose); Haiku elsewhere.
- x07 never runs from `run.sh`: the user approved one run in their core, not one per rerun.

## Go / no-go

GO for phase 2 (TerminalRuntime seam) and phase 3 (hc backend). Phase 3 carries findings 1–4 and 6 as requirements, and redoes these proofs as contract checks. Phase 4 (opt-in live in the default core) waits on the user's Herdr.app confirmation from x07. Pi's OSC 7501 reports are still docs-only: prove them in phase 3 with the scripted provider.
