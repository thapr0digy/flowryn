# A fresh leader conversation; workers compact at 300k

- Status: done
- Open: not yet run live (a real /clear and /loop typed into a Claude leader's pane); whether a ScheduleWakeup pending before the /clear also fires after it is unchecked; Pi leaders and Pi workers are left as they were

Plan p197 (cost), phase "a fresh leader". In November leader sessions ran 2-5 days at 400-480k average context, and 29% of all responses re-read over 300k tokens. Two changes keep contexts short. Neither adds a config key: the thresholds are constants beside the code that uses them.

## The leader: asked at a quiet Stop, cleared in place

All of it is in `src/leader/fresh.ts`. The one step that needs a model is writing SESSION.md (what the leader was doing, in words); the rest is plain code.

1. **Due.** A Claude leader in Flowryn's Herdr is due a fresh conversation when its last main-agent response read at least `LEADER_CONTEXT_CEILING` (250k) tokens (input + cache reads + cache writes, from the last `usage` in its transcript's final 512 KB), or when its conversation is `LEADER_CONVERSATION_MAX_MS` (24 h) old. A conversation starts at the session's start or at its last `/clear`. A resume keeps the old start, and a compaction changes nothing.
2. **Asked.** The leader's Stop hook asks once, when nothing else rides that Stop (no P0, questions, relays or follow-ups). It continues the turn with: `Flowryn fresh session: <reason>. Bring .claude/SESSION.md up to date …, then run flowryn leader fresh and end your turn. …` An ask the leader does not act on is repeated after `FRESH_ASK_AGAIN_MS` (1 h). The ask uses the hook's continuation budget like any other push (`MAX_LEADER_CONTINUATIONS`).
3. **`flowryn leader fresh`.** This is the leader's own verb (lease holder only, Claude in Herdr only; scope `self`). It records that SESSION.md is current. `leader status` shows each session's step in its `fresh` column.
4. **Cleared.** On the attention tick (`LeaderFresh`, beside the rewake), the daemon waits for a quiet moment: the leader is idle, you are inactive or away, and no push is due. It then makes the same pane checks the rewake makes (the session's own process, Herdr settled, no dialog, an empty composer) and reads them again right before the keys. Then it types `/clear`. That is the same process, session token and lease, so nothing claims anything again. Claude fires SessionEnd(clear), which leaves the session open, then SessionStart(clear). That hook re-briefs with every open item and arms a new waiter, and the user's own SessionStart hook brings back SESSION.md.
5. **The loop.** Before the `/clear`, the daemon reads the transcript (last 8 MB) for a running `/loop`. A loop is running when the last `/loop` command (yours, or a wake-up, which Claude records the same way) was followed by a ScheduleWakeup without `stop: true`. Once the new conversation has started and the pane is settled with an empty composer, the daemon types that line back, so the fresh conversation's first turn is a loop tick. A loop paced by CronCreate (`/loop 5m …`) is not typed back.
6. **Failures.** A `/clear` whose SessionStart never comes within `FRESH_CLEAR_TIMEOUT_MS` (2 min) is given up (`leader.fresh_failed`), and the leader is asked again an hour later. A loop line that cannot be typed within `FRESH_LOOP_TIMEOUT_MS` (10 min) is dropped (`leader.fresh_loop_dropped`).

State is kept in meta `leader_fresh:<session>` and deleted with the session. Events: `leader.fresh_asked`, `leader.fresh_ready`, `leader.fresh_cleared`, `leader.fresh_restarted`, `leader.fresh_looped`, `leader.fresh_failed` and `leader.fresh_loop_dropped`.

Rejected: a plain auto-compact for the leader. A compaction pays for a summary that re-reads the whole context, and the summary loses the narrative that SESSION.md keeps. Also rejected: restarting the process (`flowryn lead` again). That would mean a new session, a new claim and a new approval key, for nothing a `/clear` does not already give.

## Workers: compact at 300k, steers kept

- Every Claude worker's settings file sets `autoCompactWindow` to `WORKER_COMPACT_WINDOW` (300,000, `src/harness/claude/adapter.ts`). Claude Code 2.1.334 compacts as the context nears that size, or the model's window if that is smaller (the setting needs at least 100k). The stage goes on in the same session, and the contract already tells the worker to reread `$FLOWRYN_TASK_FILE` after a compaction.
- A compaction replaces the conversation with a summary, so a steer the worker saw but never acknowledged may be gone. Claude's SessionStart(compact) runs the worker-start hook, which now marks every unacknowledged steer that has rung (carried or seen) lost (`markLost(…, seenToo)`), and wakes the run's waiter. Each one rings again at the next tool result, as a lost carry does. A steer that has already used all its rings is not re-rung; it stays for the existing `steer_unacked` P1.

## Tests

- test/integration/fresh-context.test.ts: a leader below the ceiling gets nothing at Stop; past it, it is asked once. After `leader fresh` and the daemon's tick, which types `/clear` into a stubbed pane, the hooks of a real clear keep the same lease holder and epoch. The briefing re-lists the open item, the session stays open, and the tick types the `/loop` back. A worker's settings carry `autoCompactWindow: 300000`. After a SessionStart(compact), a seen, unacknowledged steer is lost and carried again with the next tool result, and the run stays in its stage.
- test/unit/fresh-leader.test.ts: the transcript readers (context, and a running or stopped `/loop`); the due rule; no keys while the leader is busy, while you are at the composer, with a draft, or without Herdr; the clear and loop timeouts; conversation age across compact, startup and resume; and the state removed with the session. `markLost` with `seenToo` never touches an acknowledged steer.
