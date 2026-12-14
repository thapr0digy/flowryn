# Terminal runtime seam (workers on herdr-core, phase 2)

- Status: done
- Config: `[workers] terminal`

Phase 2 of plan p365, "Flowryn workers on herdr-core". Phase 1 was the go/no-go spike (docs/notes/2026-12-14-herdr-core-go-j2.md). This phase puts one interface, `TerminalRuntime` (`src/runtime/terminal.ts`), between Flowryn and the host its worker terminals run in. Herdr is still the only host, and behaviour does not change: the same calls in the same order, the same log lines, events and records, and the same contract suite (`CONTRACT_REVISIONS` and `PROTO` are unchanged).

## `[workers] terminal`

```toml
[workers]
terminal = "herdr"   # the default, and the only value until the hc backend lands (phase 3)
```

It picks the host that worker terminals run in. Any other value fails config loading with `config_invalid` ("[workers] terminal must be one of herdr"), so the daemon does not start and doctor reports it. The key lasts only as long as the move: phase 5 deletes the Herdr backend and this key with it.

## What moved

- `src/runtime/terminal.ts` holds the interface, `TerminalError`, `Subscription`, `RUN_TOKEN`, and the pane, process and launch types that used to live in `src/runtime/herdr/runtime.ts`. Callers import from here and never from a host's own module.
- `HerdrError` extends `TerminalError` and keeps its codes. Callers that react to a host failure check `TerminalError`: the reconciler (liveness unknown), operation recovery (unknown), and the launcher (transient on `unreachable` or `timeout`).
- `src/runtime/terminal-backend.ts` is the one place a host is chosen and built. Since phase 4 that is `TerminalHosts`, with one host per backend, and a run is reached on its own host (docs/notes/2026-12-14-opt-in-live-db.md). It is a separate file because it imports the hosts, and the hosts import `terminal.ts`.
- Callers that take the interface: the daemon, launcher, reconciler, operation recovery, control, idle carry, urgent steers, leader rewake, the notifier, the event watcher, dispatch and fleet services (which hand it on to safeguard and divergences), plus the harness adapters' `PaneProcess`.
- Herdr-only on purpose, because each one checks Herdr itself: doctor's Herdr check, `setup --herdr-socket`, and the contract evidence and owned-cleanup code. Phase 3 gives each an hc branch.

## Interface choices

- Method names keep "pane" and "workspace". They are already Flowryn's words (`runs.pane_id`, `runs.workspace_id`, the `run.pane` event). A host without groups answers with the terminal itself.
- `subscribe(onPane, onClose)` hands the watcher pane ids, not Herdr events. `eventPaneId` is now internal to the Herdr backend, and an event that names no pane is dropped, as before.
- `notify` is optional, because hc has no notification call. The notifier's `herdr` channel is planned only when the runtime has it. With Herdr nothing changes.
- `endpoint` (Herdr: the socket path) replaces the launcher's cast through `transport`. It is still what `runs.herdr_session` records.
- Launching stays two steps, `openWorkspace` then `startAgent`, with the launcher's operation claim between them. Phase 3 has to settle this for hc, whose `terminal.run` starts the program when it opens the terminal: either a caller-chosen terminal name, or the claim moved ahead of the open.
- `harnessProcess` stays a host method, because Herdr's version assumes a shell owns the pane, and hc runs argv with no shell.

## Tests

- `test/unit/runtime.test.ts`: subscribe hands pane ids only, a `HerdrError` is a `TerminalError`, `endpoint`, and host choice (default, explicit, refused values, no socket).
- `test/unit/attention.test.ts`: the herdr notification channel goes only to a host that has notifications.
- Every other test changed only its imports or type names.
