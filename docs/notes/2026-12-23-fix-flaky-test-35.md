# The marked-process reap test waits for its sleepers, not the clock

- Status: done

In auto-merge verify v3370 (PR #376 at 36a61ea6), `test/unit/policy.test.ts` "with the run's marker, a marked process outside the worktree is reaped and recorded; an unmarked one is not" hit bun's default 5 s test timeout (5066 ms) while the Mac ran at about 2 load per core. Alone it passes in about 1.75 s.

## The cause

The test starts two orphaned bun sleepers through `/bin/sh -c '... &'`, builds a git repository, and runs the real reap (`runCleanup` with `psRunner`, a 200 ms grace and its ps passes). All of that is real process work whose time grows with host load, yet it ran under the 5 s default. It also slept a fixed 200 ms so each sleeper's forked sh could exec bun before the reap read its command, a guess that load can beat: the reap would then record `sh`, not `bun`.

## The fix

- In place of the 200 ms sleep, the test waits (`waitUntil`, test/helpers/harness.ts, up to 20 s) until ps (`readIdentities`) names both pids `bun`, the state the assertions need.
- The test has its own 30 s timeout, sized to two bun starts, a git repository and the reap's ps and grace passes, as the design-gate tests' load fix did (9632796e).

What it proves is unchanged: the marked sleeper is reaped and recorded (`reaped`, `reap.processes` with command `bun`, the `reap:ok:<pid>` step, the pid gone) and the unmarked one is left alive. No code under `src/` changed.
