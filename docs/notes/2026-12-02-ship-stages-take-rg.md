# Ship stages take a validation slot only for no-mistakes

- Status: done
- Open: not yet run live: a fleet's direct-PR ships starting their ship stage with the validation pool full

The verify-capacity scout (2026-12-02) found 8 direct-PR ships waiting 25-61 minutes for a validation slot they hold for about 0.4 minutes, each keeping a worker slot meanwhile (8 of 12). Every built-in workflow's ship stage named `pools = ["validation"]`, and only a no-mistakes pipeline validates there: a direct-PR ship's tests run in CI and its own verify job, and a local-only landing's verify is a verify job too.

## The rule

A built-in ship stage (`feature`, `feature-ui`, `auto`, `fix`) holds its validation slot only when the run delivers through no-mistakes. A direct-PR or local-only ship's ship stage holds no pools, so it never waits for one.

- **Where.** The built-in ship stage carries `no_mistakes_pools: true` (`shipStage()`, `src/config/workflows.ts`). `forDelivery(workflow, mode)` drops a marked stage's pools for any mode but no-mistakes. `runWorkflow` (`src/lifecycle/stages.ts`) applies it with the task's delivery mode as it is now (`task_policy.delivery_mode`, so a per-task `--mode` override counts), so every reader of a run's workflow sees the same pools: `neededPools` and the scheduler's grant, the stage text ("You hold a slot of …"), `deliveryStages` and `startPooledStages`, and `flowryn capacity`. A promoted scout's note (`src/lifecycle/promote.ts`) reads it through `forDelivery` too.
- **An explicit `[workflows]` table wins.** The marker is not a config key (`parseStage` refuses it), so a configured workflow's ship that names `pools = ["validation"]` keeps the slot for every mode, and one that names none holds none.
- **Runs frozen before this change** carry no marker and keep their slot until they end.
- **An unknown mode** (no `task_policy` row) keeps the pools, as before.
- **Verify jobs are unchanged**: a PR's verify and a local-only landing's verify still take `validation` (`src/verify/`).

## What a direct-PR or local-only worker sees

Its `deliver` from build no longer starts a pooled ship stage (`startPooledStages` finds none ahead): the delivery ends build and the stages after it at once, keeping the build handoff on `stage.delivered`, as a delivery with no pooled stage ahead always did. A send-back review it has not passed (the `fix` workflow's) is still refused by `deliveryStages`. A worker that runs `stage begin ship` gets the stage at once, with no wait for a slot.

## Tests

- `test/unit/ship-stage-pools.test.ts`: `neededPools` for each mode; a relaunch takes only its worker slot; a per-task override; an explicit `[workflows]` pool on every mode; a workflow frozen without the marker; `forDelivery` on no-mistakes and an unknown mode; `activateStage` with the validation pool full refuses a no-mistakes ship (`OverCapacity`) and starts direct-PR and local-only ones holding no lease.
- `test/unit/stage-begin-handoff.test.ts`: the pooled-delivery cases now use the feature workflow as an explicit `[workflows]` table; the built-in ship starts no stage for direct-PR and local-only.
- `test/unit/contracts.test.ts`: the Claude urgent step sees its long command run when its only pre-tool hook came before the acknowledgement (see below).
- `test/integration/workflows.test.ts`: a local-only delivery from build takes no validation lease and starts no ship stage. `test/integration/capacity.test.ts`'s shared verify/ship budget uses a `[workflows.fix]` table naming the slot.

## The contract's long-command wait (Claude revision 12)

This ship's merge verify failed the live Claude contract at "urgent while busy" (`timed out after 120s waiting for perl -e sleep 60 to start`), two of the five live runs since Claude 2.1.335 failed it: Claude 2.1.335 ran `$FLOWRYN_BIN ack m3; perl -e 'sleep 60'` as one Bash call, so its only pre-tool hook came before the acknowledgement and the step's wait, for a pre-tool after it, never ended. The urgent and interrupt steps now wait for the command in the worker's process tree for both harnesses (`waitLongCommand`, `src/contracts/suite.ts`), as Pi's already did; the fakes run a real `perl -e sleep N` child, so the offline suite proves it too. `CONTRACT_REVISIONS.claude` is 12.
