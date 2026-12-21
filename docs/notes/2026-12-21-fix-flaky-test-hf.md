# Contract steps wait for the turn their end-turn steer asked to end

- Status: done
- Open: claude revision 19 and pi revision 11 need a live `flowryn doctor --contracts` pass

`test/integration/contracts-offline.test.ts > pi: every step passes` failed under `FLOWRYN_TEST_JOBS=8` (verify v3030) at the temp dir step: `timed out after 15s waiting for steer m7 to be acknowledged (m7 carried +0ms, seen +173ms)`.

The cause was in the suite, not the fake. The interrupt step sent m6 ("acknowledge, reply FOUR and end your turn") and returned as soon as m6 was acknowledged, while the worker was still in that turn. The temp dir step then sent m7 at once. Under load m7 reached the worker before its next model request, so that request carried m7 and the scripted Pi model, whose steps are fixed, played its next step: `say FOUR`. The turn ended with m7 seen and never acknowledged. The live Pi gate uses the same scripted provider, so it had the same race with a narrower window.

Every other step with an end-turn steer already waited for "idle again", but on `liveness === "idle"` alone. That can read idle from before the steer woke the worker (an interrupt's idle, a turn-start hook not yet landed) or from a lapsed busy lease. One helper, `waitTurnEnded` in `src/contracts/suite.ts`, now waits until the turn-end hook set `idle_since` at or after the steer's acknowledgement. The interrupt, deliver while idle, urgent while busy, toolkit and temp dir steps all use it.

The suite's steps changed, so `CONTRACT_REVISIONS` goes to claude 19 and pi 11 (`src/contracts/revision.ts`).

Tests: `test/unit/contracts.test.ts` "contract interrupt step" plays an interrupted worker that acknowledges at once and ends its turn 400 ms later, while its run still reads the interrupt's idle. It fails on the old step, which returned at the acknowledgement. `test/integration/contracts-offline.test.ts` was run repeatedly beside the integration suite.
