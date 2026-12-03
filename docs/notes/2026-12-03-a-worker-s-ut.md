# A worker's workspace trust survives another Claude session rewriting ~/.claude.json

- Status: done
- Open: not yet seen live; a `run.trust_restored` event on a real launch would confirm the cause

Verify v1940 (2026-12-03) failed the Claude contract's launch step on 2.1.335: the run's `run.launching` event says trust was registered for the worktree and its repository, yet the pane showed Claude's trust dialog until the launch timeout (evidence `~/.flowryn/data/contracts/claude-2.1.335-2026-12-03T12-52-59-055Z-verify-only.evidence.json`). The likely cause is another Claude session (the leader, or a worker running that verify) writing back a copy of `~/.claude.json` it read before Flowryn's write, which drops the new project entries before the worker reads them.

## What changed

- `checkOrRegisterTrust` (`src/harness/claude/trust.ts`) in `register` mode returns a `reassert` with its `Trust`. It checks the store again for the paths git already proved, and writes the same two entries back if they are gone, with the same fingerprint-and-refuse write and the same import-consent rules. It runs no git and cannot name another path. `check` mode has none, since it never writes.
- The launcher (`src/lifecycle/launcher.ts`) calls it right before the launch keys, after the pane is ready. A failure fails the launch as a `preTrust` failure does, and a rewrite it repairs is noted in `run.launching`'s `trust`.
- A guard then calls it every 100 ms while the worker boots. It stops at the first worker hook since this launch (Claude runs none before its trust dialog is answered), at a newer launch, at the run's end, or after `trust_wedge_ms`. Each repair is a `run.trust_restored` event. A check it cannot make is a `run.trust_guard_failed` event, and the guard stops there.

## Why this design

- **Flowryn still never answers a dialog with keys** (design section 5 preTrust). Answering the trust dialog when its screen names the run's worktree would also work. But it parses screen text that changes across Claude versions, and an Enter that lands after the dialog changed would act on something else. Writing again only what `preTrust` already decided to write cannot trust a folder Flowryn did not mean to trust.
- **A check before the keys alone is not enough.** Claude reads the store a moment after it starts, so a stale write can still land between the keys and that read. The guard covers that window. It costs one read of one file per tick, for a few seconds per launch.
- **No scratch `CLAUDE_CONFIG_DIR` for contract runs.** A config directory isolates Claude's stored login too, so a fresh one shows the first-run wizard (docs/cutover-notes.md, the live cutover script). It would also stop the contract from proving the store real workers use.
- The race is narrowed, not closed. A rewrite that lands within one tick before Claude's read still shows the dialog. The trust wedge's P1 still covers that case.

## Contract revision

Unchanged. The contract proves the same launch, hooks and settings; this only repairs the store when another writer races it.

## Tests

- `test/unit/harness.test.ts` "a rewrite between the trust write and the launch drops the entries; reassert writes the same two back and keeps the rewriter's keys". The same file covers check mode having no `reassert`, and a `reassert` refusing once imports are declined.
- `test/integration/workers.test.ts` "another session's rewrite of .claude.json as Claude boots drops the trust; ...". The new fake step `FAKE: trust-race <ms>` (`test/helpers/fake-harness.ts`) drops every project entry at boot and reads trust once `<ms>` later. Without the guard the worker never starts.
