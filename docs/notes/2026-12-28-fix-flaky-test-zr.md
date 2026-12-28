# A chat answer's grant reaches the leader past a slow daemon

- Status: done

In verify v4134 (task stamp-the-review-6a), `test/integration/chat-grants.test.ts` "a notice Claude has not yet written to its transcript refuses the use until it has" failed under `FLOWRYN_TEST_JOBS=8` with `no grant in []`. It then passed 3 of 3 alone (v4135). It did not fail in 18 runs, 6 at a time, nor in 5 runs at once beside three other integration files: the host has to be loaded enough to slow the daemon past 2 s.

## The cause

The failure was not in the notice part of the test. It came at its first step: the AskUserQuestion's PostToolUse hook returned no context, so the leader saw no `Grant c<N>` line.

Hooks wait 2 s for the daemon (`WORKER_TIMEOUTS`, `src/api/worker-timeouts.ts`), then step aside with no output, so a busy-signal hook never stalls a turn. The leader's PostToolUse after an AskUserQuestion is not only a busy signal, though. The daemon turns your answer into a chat-answer grant (`postAsk`, `src/policy/grants.ts`) and the hook hands the grant's line to the leader. A daemon slower than 2 s still records the grant and marks the question answered, but the hook has gone. The leader never hears of a live grant, and you are asked again. A real Claude leader on a loaded host does the same.

## The fix

A Claude leader's AskUserQuestion PostToolUse waits 60 s, like the Pi confirm tools' hooks (`hookTimeouts` in `src/cli/commands/hook.ts`, `CONFIRM_TOOL_TIMEOUTS` in `src/api/worker-timeouts.ts`). You have just answered and are waiting on the reply. Claude's own hook timeout (the leader settings set none for PostToolUse, so its default) still bounds it. Every other hook, including PostToolUse after any other tool and a worker's AskUserQuestion (a worker gets no chat-answer grant), keeps the 2 s wait, except the leader's prompt hook while a typed answer is pending (docs/notes/2026-11-30-accept-the-user-bk.md). The leader's later `flowryn grant use` is allowed by its static `Bash(flowryn *)` rule, so it needs no daemon answer in its PreToolUse.

A longer wait only for the daemon side (recording nothing once the hook gave up, as a late worker Stop does) was rejected: the grant would still be lost, only consistently.

## Tests

- `test/integration/chat-grants.test.ts` "a daemon slower than a hook's 2 s still hands the leader your answer's grant": the daemon is stopped (SIGSTOP) for 3 s while the answer's PostToolUse runs. On the old wait the leader gets `no grant in []`, the error verify v4134 showed; now it gets the grant and uses it with no prompt.
- The same file, "a stalled daemon never holds a worker's own AskUserQuestion": the worker's hook steps aside while the daemon is still stopped.
