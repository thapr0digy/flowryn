# A SIGHUP during startup no longer kills the daemon; an auto-merge's red test reruns alone

- Status: done

On 2026-12-09 verifies v2297 and v2298 (two auto-merges) both went red on one test, which also failed on main: test/integration/cli.test.ts "an edit the daemon has not read shows as a difference; SIGHUP applies it; a rejected reload keeps the last valid config", timing out after 10 s "waiting for the daemon to record the SIGHUP". Every Flowryn merge was blocked behind it.

## Root cause: the daemon died of the SIGHUP

The daemon answers on its socket (and `flowryn config` works) before its startup ends: the harness version check, Herdr watcher start and the reconciler's first pass still run after the listener opens. Its SIGHUP handler was installed only after all of that. A SIGHUP in that window met no handler, and Bun's default for SIGHUP ends the process (exit 129). The test sends SIGHUP right after the daemon first answers, so on a loaded host the daemon died and `flowryn config` reported it not running until the wait gave up. No timeout would have fixed it. The config-reload hook (docs/notes/2026-11-30-editing-the-daemon-e7.md) could kill a starting daemon the same way.

Fix (`src/daemon/daemon.ts`): SIGHUP is handled from the start, with SIGTERM and SIGINT. One that comes before the reload is in place is remembered and applied once, as soon as it is (since 2026-12-29 that is before the socket serves a verb; see the next section); after that each SIGHUP reloads at once. What a reload accepts or rejects is unchanged, and a rejected reload still keeps the last valid configuration.

## A startup SIGHUP is applied at once, not at the end of startup (2026-12-29)

Verify v4413 (task file-one-fix-g6) went red on test/integration/toolkit.test.ts "an Edit is in force before the next step": the config-reload hook answered "SIGHUP sent, but the daemon has not recorded the reload yet", although the next `flowryn config` showed the edit in force. The reload was in place only after the whole startup (harness check, Herdr watchers, the reconciler's first pass), but the socket serves verbs from `resolveReady()`, before all of that, and a dispatch is granted and launched at once (`grantNow` does not wait for `scheduler.start()`). So a worker could be running, edit config.toml, and send its SIGHUP while startup still ran; the hook waits 3 s for the reload, and on a loaded host startup took longer. Holding startup 3.8 s or more after its reconciler pass made the test fail every time.

Fix (`src/daemon/daemon.ts`): the reload is installed just before `resolveReady()`, so it is in place before the socket serves any verb. The hook pings the daemon before it sends SIGHUP, so its SIGHUP is now always applied at once. A raw SIGHUP before that point is still remembered and applied when the reload is installed.

Test: `test/integration/cli.test.ts` "a SIGHUP once the daemon answers is applied at once, while the rest of startup still runs, and does not stop it" holds startup at the harness check and requires the reload recorded before the reconciler's startup pass has run. Before the fix it times out waiting for the reload.

## An auto-merge's verify reruns a lone failing test

docs/notes/2026-11-28-a-task-verify-5s.md gave a leader's `flowryn verify` one rerun of its failing tests alone before the red is reported. An auto-merge's verify (and an auto-verify's) now gets the same one. In `fromVerifying` (`src/verify/auto-merge.ts`), a red at a step that exited non-zero first goes through `rerunFailingTests` (`src/verify/route.ts`), the one rule both paths call. When a rerun is earned, the row goes back to `queued` on the rerun's request (the same head, source `auto`), and nothing is sent back. When the rerun finishes, `judgeTaskFlake` judges it before the row moves on:

- **green**: `verify.flake`, the `flaky_tests` row and one fix task, as for a leader's verify. The row goes on (`waiting_checks`, or `verified` for an auto-verify).
- **red**: `verify.flake_rerun_failed`, and the rerun is routed as any red: sent back with the rerun's log, or held.

There is still at most one rerun at a head, and the weekly rule and the log parser are unchanged.

## Tests

- The SIGHUP during startup: the `test/integration/cli.test.ts` test named in "A startup SIGHUP is applied at once" above. It replaced this fix's first test, which only required the reload once startup had ended; with the old daemon that one failed exactly as v2297 did ("timed out after 10000 ms waiting for the daemon to record the SIGHUP").
- The 20-run check: `bun test test/integration/cli.test.ts -t "flowryn config"` 20 times in a row while `bun run test:unit` ran alongside (load average 38): 20 of 20 passed.
- `test/unit/verify-route.test.ts` "An auto-merge verify's lone failing test is rerun alone before it is reported red" (rerun queued, no send-back; green records the flake and the row goes to `waiting_checks`) and "an auto-merge's red rerun is sent back from the rerun, with no second rerun at that head". Both fail without the `src/verify/auto-merge.ts` change and pass with it.
