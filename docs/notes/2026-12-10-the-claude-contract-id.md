# The Claude contract's toolkit step asks for its ack as a call of its own

- Status: done
- Open: archive learning l113 once this lands (a worker token cannot); not yet run live at revision 13

The Claude contract suite's toolkit step (src/contracts/suite.ts) failed twice on 2026-12-10 with "m7 seen, turn ended without ack (model ignored the steer)". The worker had run `$FLOWRYN_BIN ack m7; gh --version` as one Bash call; the github toolkit rule refused the whole call, so the ack never ran. It passed in the 13 other runs since 12-07.

## What changed

- The step's steer (`TOOLKIT_STEER`) asks for the ack first, as a shell call of its own, then `gh --version` in a separate call, and says why: a shell call that runs gh is refused whole. The phrases the offline fake keys on ("Acknowledge", "run exactly this command once: gh --version") stay.
- If the ack still never comes and a github `toolkit.denied` event was recorded, the step's failure adds "the worker likely joined its ack to the gh call, which is refused whole". No other step runs gh, so any github denial in the run is this step's.
- The step still waits for the github denial; the toolkit rule and the static layer are unchanged.
- `CONTRACT_REVISIONS.claude` 12 → 13: the next gate run proves the new step live once.

## Rejected

- Accepting an ack that arrives after the denied turn: the ack never ran, so nothing arrives; the steer re-rings only at the contract's 600 s ring interval, past the step's 240 s wait. It would need a recovery steer with its own ack.
- A recovery steer inside the step ("ack m7 on its own"): deterministic but adds a steer, a second ack and ordering rules for a 1-in-14 event. It is the follow-up if the named joined-ack failure shows up again.
- Changing the toolkit's deny text: out of scope, and every worker would see contract-specific text.

## Tests

- `test/unit/contracts.test.ts` "contract toolkit step": the steer asks for a separate ack call; a joined ack is named when gh was denied; the plain cause stays when it was not.
- `test/integration/contracts-offline.test.ts`: the Claude suite still passes every step against the fake.
