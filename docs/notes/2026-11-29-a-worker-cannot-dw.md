# A pipeline still in its ci step after a send-back is not "outside the cap"

- Status: done

The task asked for a hook refusal: a worker may not start the no-mistakes pipeline while its ship stage waits for a validation slot. It followed two `validation_outside_cap` P1s on 2026-11-28/29 (flowryn-export-import-by, re-land-the-fq) that the leader took for workers re-running the pipeline after their auto-merge verify was sent back.

Neither worker ran it. In both, the event log and the worker transcript show one pipeline run (`01M8JSHMH6GQ6NAA1NPNQ2B2FE`, `01M8JVEB9NSBZEK4TBNM3D30VP`) started under the granted ship stage. The worker delivered and went idle while that run stayed in its `ci` step. The send-back then set the run back to `running` and stage ship back to `waiting`. The next status read saw the same pipeline run active, so `applyNmObservation` flipped the run to `validating`. `flagOutsideCap` judged that pipeline against the stage's state at that read, not at the pipeline's start. A hook refusal would not have fired in either case.

Decision q203 (detection-fix): each pipeline run is judged once, at its first sighting. `flagOutsideCap` skips a no-mistakes run that an earlier `run.validating` event of the same Flowryn run already named, because that sighting already judged it against its own stage. A new pipeline run started while the stage waits, or a pipeline first seen then, is still flagged. The send-back text reaches the worker only when the stage is granted (it is the stage note), so its "deliver again" wording stays.

The hook refusal was not built. A worker that really starts the pipeline early is still flagged after the fact, as before, and `deliver --pr` is still refused until the stage holds its slot.

Tests: `test/unit/validation-outside-cap.test.ts` (the incident's shape fails at 6aa5659 and passes after the change; a new pipeline run, and a first sighting while the stage waits, are still flagged).
