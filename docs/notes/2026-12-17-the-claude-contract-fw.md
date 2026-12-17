# Claude 2.1.351: a Flowryn stop is not the user's

- Status: done

Claude Code 2.1.351 changed how a cut tool reads to the model. Flowryn's interrupt key (an urgent steer's cut, or the leader's `flowryn interrupt`) now shows as "The user doesn't want to proceed with this tool use … STOP what you are doing and wait for the user", then `[Request interrupted by user for tool use]`. Every later turn, until the user writes, also carries a reminder: "You were stopped before you had finished, and the user has not written since. Do not start or go on with the stopped work in this turn; offer to, once." The waiter's pointer then reached a worker that read the stop as the user's. It asked for a go-ahead instead of reading its inbox. The live Claude contract failed at "urgent while busy" or "interrupt" on main and on every branch (docs/m0-verdicts.md c04).

## The fix

Once Flowryn has sent an interrupt to the run's current session (a `run.interrupt_sent` event since `launched_at`), the Claude pointer gets one more sentence, `FLOWRYN_STOP_NOTE` (`src/harness/contract-text.ts`). It says Flowryn stopped the earlier tool call or turn for the leader, not the user, and that the worker should act on the steer without waiting for a go-ahead. The asyncRewake waiter (`hook wait-steer`) and the idle-carry fallback both print it through `claudeSteerPointer` (`src/lifecycle/control.ts`), which decides when from the event the interrupt already records (`lastInterruptSent`, shared with the turn-end guard). A refused interrupt records no such event, and a relaunched or resumed session starts without the note.

Why the hook's pointer and not the contract's worker prompt: real workers get the same cut and the same reminder from Claude. The pointer arrives in the same turn as the reminder, so the worker reads both together. A line in the launch prompt would sit far back in the context and would not help a worker resumed from an older session. The note stays on for the rest of the session because Claude repeats its reminder every turn, not only the first one after the cut.

Security: the note gives no tool result any authority. It states one fact, that the stop was Flowryn's, and sends the worker to its inbox, which it reads through its own verified verb. The steer itself stays the only instruction.

The Claude contract revision goes from 16 to 17 (`src/contracts/revision.ts`), since the steer text its steps prove has changed.

## Tests

`test/unit/interrupt.test.ts`: no note before an interrupt or after a refused one. After a verified interrupt the pointer is the old line plus the note, and a new session clears it. The offline contract suite's fake Claude matches the pointer by its unchanged prefix.
