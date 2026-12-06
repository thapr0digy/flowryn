# A leader with work and no loop armed is asked for the loop

- Status: done
- Open: not yet seen live on a leader after /clear
- Config: `[leader] loop_prompt`

The user, 2026-12-06: "You forgot to run the loop after clearing. Make sure that never happens again if you know there are still tasks to do". The preference already said to restart the loop after a /clear; the leader skipped it. A rule the leader breaks becomes a check.

## The setting

`[leader] loop_prompt` (default `"/loop follow ~/.flowryn/leader/loop.md"`): the line the leader is told to start. It must be one self-paced `/loop` line (`/loop <prompt>` or bare `/loop`); anything else, including the fixed-interval form (`/loop 5m ...`), is `config_invalid`: `flowryn lead` refuses to start with it, and the Stop hook refuses it at a turn end. The interval form runs on a schedule and never calls `ScheduleWakeup`, so it would never count as armed. It is a config key because the preference that names the loop is free text, and a hook should not parse it.

```toml
[leader]
loop_prompt = "/loop follow ~/.flowryn/leader/loop.md"
```

## How it works

All of it is in `src/leader/loop-armed.ts`. The state is in meta (`leader_loop:<session>`): the due time of the last allowed wake-up that has not fired yet, whether the leader stopped the loop, and the turn it was last asked in.

- **Armed.** When the leader's PreToolUse hook allows a `ScheduleWakeup` (`preToolUse` in `src/leader/hooks.ts`), it records the due time (now + delay) and appends `leader.loop_armed`. `stop: true` records the stop and appends `leader.loop_stopped`. A denied wake-up records nothing. It also records the wake-up's `prompt` (trimmed). A wake-up counts as armed until it fires. A prompt at or after the due time fires it when it starts a new turn (`startTurn`), or when it is taken into the running turn and its text (trimmed) equals the recorded wake prompt; a typed message taken mid-turn never matches. Firing clears the due time and appends `leader.loop_fired`, so the wake turn must re-arm, or its Stop asks for the loop. The arming turn, a user turn that started before the due time, and a typed mid-turn message leave it armed. Known edge: a user prompt that starts a turn in the instant between the due time and the wake firing counts as the wake, which costs one needless ask.
- **Asked.** The Stop hook of a Claude leader that holds the lease, once nothing else rides that Stop (a P0, questions, relays, action items, a fresh-conversation ask), checks the work its lens sees. That is the briefing's numbers (`fleetWork` in `src/attention/briefing.ts`): live ship and scout runs, and queued tasks whose status is ready. If there is work, no armed wake-up and no stop this conversation, the hook continues the turn once with one line naming the loop prompt, and appends `leader.loop_nudged`.
- **Once a turn.** The asked turn is recorded, so the next Stop of that turn passes (no wedge). The next turn asks again if the loop is still not armed. A reader (not the lease holder) and a Pi leader are never asked.
- **Stop means stop.** After `ScheduleWakeup stop: true` the hook stays silent for the rest of the conversation, unless the leader arms a wake-up again (an allowed `delaySeconds` clears the stop). A new conversation (a /clear, a resume, a new session; not a compaction) starts over: `sessionStart` clears the state. The state also dies with the session (`closeSession`).

The daemon never starts the loop itself (out of scope). A daemon-typed `/clear` (src/leader/fresh.ts) still types back a running loop, which arms it again before the first Stop.

## Tests

`test/unit/leader-loop-armed.test.ts` (the AGENTS.md law; fails at 77c2d1d) covers these cases:

- not armed with a run in flight, or with a ready queued task: blocks, naming the prompt
- a second Stop in the same turn passes, and the next turn asks again
- armed: the arming turn stays silent past the due time, and so does a user turn that started before it
- a turn started at or after the due time is the wake: asked unless it re-arms
- the wake prompt taken into a running turn after the due time spends it; a typed mid-turn message does not
- a denied wake-up arms nothing
- after `stop: true`: silent, through a compaction too, until a /clear
- nothing in flight or ready, or only a held task: silent
- a reader is never asked
- the state is deleted with the session
- the events written (nudged, armed, fired, stopped)
- the config key, which refuses the fixed-interval `/loop 5m ...` form

Integration tests whose leader is not about the loop end it on purpose. `FakeClaudeLeader.leaveLoopOff()` does that in `away`, `leader-wakes` and `leader-relay`, and a `pre-tool` ScheduleWakeup stop does it in `mid-turn-prompts` and the race 3 test in `races`. Without that, makeLeaderEnv's live worker run makes each turn's first Stop ask for the loop.
