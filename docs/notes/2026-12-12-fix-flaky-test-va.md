# A dead tasks-axi's lock no longer wedges the journal

- Status: done

`test/integration/crash.test.ts` "repeated random kills while adding" failed about one run in five, alone or under load: after the last restart one intent stayed pending with `LOCKED: backlog is locked by another tasks-axi process`, retrying at 1 s, 5 s, then 30 s, past the test's 20 s wait.

The cause was in the product, not the test. A kill -9 can land while the daemon's tasks-axi is mid-write. The restarted daemon's owned-process recovery (`recoverOwnedProcesses`, `src/runtime/bounded.ts`) then ends that tasks-axi with SIGTERM. tasks-axi 0.2.5 (node) releases its `<file>.lock` in a `finally` block, which a signal skips, and it never breaks a stale lock itself (M0 t03). So Flowryn's own recovery left a lock that held every later write to that file until someone removed it by hand. A `runBounded` timeout that ends a mutation leaves the same lock.

## The fix

When a mutation answers `LOCKED`, the journal (`Journal.mutate`, `src/journal/journal.ts`) calls `releaseDeadLock` (`src/journal/tasks-axi.ts`). tasks-axi writes `<pid>:<nonce>:<ms>:<n>` into its lock. When that pid no longer exists (`kill(pid, 0)` answers ESRCH), the lock is removed if it still holds the same token, and the mutation runs once more. A holder that still exists, or one this process may not signal (EPERM), keeps its lock, and the intent backs off and raises the P1 "backlog out of sync" item as before.

Rejected: removing the lock in startup recovery for each tasks-axi it ended. The lock's pid can be a child of the ledger's group leader (a wrapper script), and that path misses a lock left by a timeout. Also rejected: letting recovery wait for an orphaned tasks-axi to finish. That delays every start, and a machine crash leaves the same lock anyway.

## Tests

- `test/unit/journal.test.ts`: a lock holding a reaped pid is removed and the add applies against the real tasks-axi (fails without the fix); a lock holding a live pid is kept and the intent waits.
- The crash test is unchanged. Before the fix it failed 1 of 8 and 1 of 3 runs alone. After it, 15 of 15 runs of the file passed alone and 10 of 10 passed beside 40 other integration files.
