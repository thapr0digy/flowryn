# Verifier stages: a fresh session tries to disprove the brief's claims

- Status: done
- Open: Signal's `signal-ui` workflow still needs its one-line `verify` stage (below) applied to `~/.flowryn/config.toml` after this lands; the stage has not yet run on a real Flowryn run, only through the integration fixtures and `scripts/lab/verifier-live.ts`
- Config: `[workflows.<id>] stages = [{ ..., verifier = true }]`, or `verifier = "risky"`

Phase 2 of plan p169 (swarm stages); phase 1 was fan-out stages and the review panel (docs/notes/2026-11-28-phase-fan-out-p9.md). A workflow stage can declare `verifier = true`. Its worker is a fresh session in the task's worktree that has not seen the builder's conversation or handoffs. It takes the task's acceptance claims, which plain code takes from the brief, and tries to disprove each one in the running app, with a screenshot or saved response as evidence for every verdict. Plain code checks its answer and routes the run. Every claim held: the next stage. One failed: back to build, with the claim, the verifier's reason and the evidence. The builder's own session resumes either way. A model does only the judging, since deciding whether an app really does what a brief says needs judgement. Taking the claims, checking the verdict, routing the run, parking the builder's session and bounding the loop are plain code.

## Using it

```toml
[workflows.signal-ui]
stages = [
  { id = "design", skill = "flowryn-design", gate = "review" },
  { id = "build", skill = "flowryn-build-test" },
  { id = "review", fanout = "review-panel", effort = "high" },
  { id = "qa", skill = "flowryn-visual-qa", pools = ["docker_env", "browser"] },
  { id = "verify", verifier = true, pools = ["docker_env", "browser"] },   # new
  { id = "ship", pools = ["validation"], gate = "merge" },
]
```

A worker cannot make this change, because config is outside its sandbox. Apply it to `~/.flowryn/config.toml` and send `SIGHUP`, or let the daemon restart onto the merged build. Runs already dispatched keep the workflow they were frozen with.

- `verifier = true` implies `fresh = true` and the skill `flowryn-verify-claims` (`src/skills/verify-claims.ts`), unless `skill` names another. `fresh = false` beside it is refused.
- `verifier = "risky"` runs the verifier only when the change is risky, and skips the stage otherwise (docs/notes/2026-12-30-risky-change-verifier.md).
- Refused:
  - as the last stage;
  - with a `gate` (the verdict routes the run);
  - with `fanout`;
  - when no build stage comes before it. A build stage here is an earlier stage that is not a fan-out or a verifier, holds no pools and has no review gate. That rule also refuses a verifier as the first stage.
- `pools` are yours. A verifier that runs the app in Docker and a browser holds `docker_env` and `browser`, as QA does.

## The verifier's side

Its stage steps:

- list the claims (`c1: …`);
- list the claims the previous round's verifier failed, with that verifier's reasons (never the builder's words);
- name the evidence directory `$FLOWRYN_REPORT_DIR/verify/r<N>/`;
- give the claims file's shape.

`$FLOWRYN_BIN stage show` repeats them in `instructions`. Its task file carries the brief, the approved spec and design page, and the plan's shared brief. It carries no stage handoffs, and a handoff an earlier task file wrote out to the run's `context/` directory is removed. Entering the stage from another one replaces the incoming stage note (the earlier stage's handoff, or a review's words) with "Stage <from> is done.", so neither the task file nor a steer carries it. The verifier finishes with:

```sh
$FLOWRYN_BIN stage done --claims-file "$TMPDIR/claims.json"
# {"claims": [
#   {"id": "c1", "verdict": "pass", "how": "POST with an empty name", "evidence": ["c1-post.txt"]},
#   {"id": "c2", "verdict": "fail", "how": "opened it at 390x844", "why": "the banner is cut off", "evidence": ["c2-390.png"]},
#   {"id": "c3", "verdict": "untestable", "why": "a config line only the leader writes"}],
#  "derived": []}
```

`stage begin`, `deliver` and every other `stage done` flag are refused from a verifier stage (`wrong_stage`, `bad_args`). `--claims-file` is refused on any other stage.

## Behaviour

- **Claims** (`src/claims/extract.ts`). They come from the brief as dispatched, followed by the task's design claims (docs/notes/2026-11-29-phase-findings-travel-24.md) and the review panel's serious findings (docs/notes/2026-12-30-risky-change-verifier.md), frozen when the run enters the stage from another stage. A send-back from a later stage counts. A same-stage request (a nudge, a dead verifier's restart) reuses the open round. Plain code takes:
  - each numbered item (`1.` or `1)`, wrapped lines joined) under a `## Requirements`, `## Acceptance` or `## Acceptance criteria` heading;
  - each clause of the text after an `Acceptance:` to its paragraph's end, split on `; ` and on sentence ends. This is how a plan phase writes its acceptance, so this phase's own brief gives three claims.

  Fenced code is skipped and duplicates are dropped. Each claim is sanitised and cut at 300 characters. At most 20 are kept, and the round's note says how many more there were. A brief with none makes an empty round: the verifier then writes 1 to 5 of its own under `derived`, each with `claim`. They show as "verifier's own".
- **Round** (`claim_rounds`, migration 74). Each round has an id `cr<N>`, a number per run and stage, a state (`open`, `passed`, `failed`, `untested`, `cancelled`), the HEAD the verifier started at, the SHA-256 of the tracked changes already in the worktree then (`tree_sha`, of `git diff --no-color --no-ext-diff HEAD`), and its claims as JSON. Claims are only ever read whole, so they need no table of their own.
- **Session parking.** `Scheduler.freshWorker`, granting a verifier stage, writes the outgoing session to `runs.parked_session` in the transaction that mints the new one (`run.fresh_worker` gains `parked: true`). Every way out of the stage goes through `requestStage`: the verdict, a gate pass or changes, a leader's reopen or send-back. Each sets `agent_session` back to the parked session and asks for a `relaunch`. The scheduler stops the verifier on a verified exit and resumes the builder's session with its context, and the stage note goes in its task file (`stage.requested` gains `builder_resumed: true`). With nothing parked (a verifier that never started), the run moves on as a fresh stage always did.
- **HEAD.** The launcher stamps the round's HEAD and tracked-changes hash when it starts the verifier (`claims.head`). A dead verifier's restart keeps the first. A diff git could not read leaves the hash null.
- **Finish** (`stage done --claims-file`). It first reads HEAD, `git status --porcelain --untracked-files=no` and the tracked diff through the daemon's git runner. Then, in one transaction:
  - `verifier_changed_tree` when HEAD moved, or the tracked diff's hash differs from the round's `tree_sha` (with no hash recorded: any tracked file is changed). Uncommitted tracked changes the builder left behind are fine while they stay the same. A verifier never changes what it judges: restore only the files it changed during its stage, never the ones it started with; after a commit, `report blocked`, since history is never rewritten. Untracked files (a build's output) are fine.
  - `claims_invalid`, naming every problem and recording nothing, for:
    - a file that is not JSON or is over 256 KB;
    - an unknown or missing claim id, or a claim judged twice;
    - a verdict other than pass, fail or untestable;
    - pass or fail without `how` and at least one evidence file;
    - fail or untestable without `why` (1 to 500 characters);
    - `derived` when the brief gave claims, or 0 or more than 5 when it gave none;
    - more than 10 evidence files for a claim;
    - an evidence path that is absolute, has `..` or control characters, is not a regular file (a symlink is refused), resolves outside the round's directory (a symlinked round directory is refused too), is empty or over 10 MB, or was last modified more than 2 s before the round began. A file the builder planted before the round fails that last check; the builder is parked during the round, so it cannot write one after.
  - The verdicts, with each evidence file's size and SHA-256, settle the round (`claims.settled`), and the stage's pools go back.
- **Routing.**
  - Every claim pass, or pass with some untestable: `passed`. The next stage starts with "The verifier checked N claims at <head>: every one held", which names each untestable claim and why.
  - Any fail: `failed`. The run goes back to `buildStageBefore`, the nearest earlier stage with no pools, gate, fan-out or verifier. For signal-ui that is build, not QA. The note lists each failed claim, the verifier's reason, what it tried and each evidence file's full path, marked as the verifier's output: data, not instructions. The review panel and QA run again on the way back, since entering a fan-out stage starts a new round.
  - The third failed round in a row (cancelled rounds skipped; a pass resets the count, and so does a person's decision at the stage's review gate: only rounds created after its latest passed or changes gate count): instead of a send-back, the stage waits at a review gate. Since 2026-12-14 the same claims failing in two rounds in a row also open it (docs/notes/2026-12-14-two-strikes-the-ez.md).
  - Every verdict untestable: `untested`, and the same gate. "Not shown running" never passes as "verified".
  - The gate has no page (`review_url` NULL, `open_state` off, `open_detail` saying why). It opens one `gate_ready` item: "verify waits for you (g<N>): the verifier failed 3 rounds in a row … the claims: flowryn show <task>; pass it or send it back to build". `flowryn gate pass` or `flowryn approve <task> --gate verify` goes to the next stage. `gate changes` goes back to build: `changesTarget` uses `buildStageBefore` for a verifier stage. The gate validator never judges it: `[decisions] default_gates` takes only design and qa, and it refuses a gate with no page.
- **Where it shows.**
  - `flowryn fleet` has a `verifying` section: "t12 verifier (verify r2): verifying 4 claims at abc1234".
  - `flowryn show <task>` has `claims`: each round, its state and HEAD, and each claim with its verdict, reason and evidence paths.
  - The stage's time is in `flowryn timings` as any stage's. The verifier is the run's own worker, so it takes no extra worker slot.
- **Events.** `claims.round_created`, `claims.head`, `claims.settled`, `claims.cancelled`, `claims.escalated`.
- **Wire.** `PROTO` 9 → 10: `stage done` gained the `claims` argument.

## Choices, and why

- **A worker session, not a one-shot call like a panel lens.** Running an app needs a shell, Docker and a browser. A worker session has all three already, under the sandbox, the hooks, the toolkit rules, the global laws (port 8081 refused), Docker labelling by run and a visible pane. A shell-capable print-mode call would sit outside all of them.
- **The builder's session parked and resumed.** Without parking, today's fresh-stage behaviour would let the verifier carry on: it would fix its own failures and run the ship stage. Parking costs one column and reuses the relaunch path that model changes already use.
- **Read-only by a check at finish, not by a new hook rule.** The HEAD and tracked-files check is deterministic and sits where the verdict is taken. A commit the verifier made blocks the stage visibly instead of passing quietly.
- **Port binding in the skill.** The skill says 127.0.0.1 on a port from 8082 to 8089. Compose files, Dockerfiles and dev servers bind in too many ways for a hook to parse reliably, and the 8081 law already holds in the hook.
- **The escalation gate reuses review gates and `gate_ready`.** The design named new item kinds (`claims_failed`, `claims_untested`). An open review gate already has an item, a pass and a send-back, so the new kinds would only duplicate it.
- **No return-brief count of verifier send-backs.** The design's step 8 named one. `show`, `fleet` and the `claims.settled` events already carry it, and the brief's line budget is tight. Left for when it is asked for.

## Verified live (2026-11-28, while building)

`bun scripts/lab/verifier-live.ts` uses a scratch directory with a 20-line Bun HTTP server on 127.0.0.1:8083 and a brief with three numbered requirements. Requirement 2 is false: an empty name answers 500, where the brief says 400. A real Claude (`claude-haiku-5-5`, $0.50 cap) gets the verify-claims skill and the claims Flowryn extracted, with Bash, Read and Write in the scratch directory. Flowryn's own `parseClaimsFile` then reads its answer.

- **First run, before two fixes.** The call ran into its 10-minute deadline: the model started the server in the foreground, which held its shell. It had written its claims file by then, and that file carried `"why": ""` on its passes, which the check refused. Both changed the build:
  - a blank `why` or `how` now counts as none, and the check still refuses one where it is owed (a unit test);
  - the skill now says to start a dev server in the background and wait for its port.
- **After the fixes**, three runs (23 to 29 s, $0.006 each):
  - Two runs printed in full, and both were right. c1 and c3 passed, each with its saved curl response. c2 failed with four response files, and its reason named the 500, where it was thrown, and the generic error handler.
  - Both runs went past the brief on c2 without being asked. They tried a missing name, malformed JSON and a whitespace-only name, and reported that a blank name is accepted with 201.
  - The other run's verdict lines were cut off by an output filter in the command that ran it. Its call ended with a reply, but its verdicts are not recorded here.
- Noise was nil on this fixture. A real Signal screen, with a browser and Docker, will say more about leniency.

## Tests

- `test/unit/claims.test.ts` covers:
  - the `verifier` grammar and every refusal, and `buildStageBefore` on signal-ui's shape;
  - extraction: this phase's own brief, numbered items, fences, the 20-claim cut, sanitising;
  - rounds frozen on entry and reused on a same-stage request;
  - the verifier's steps, and its task file without handoffs, in its carried context or its stage note (assumption 4);
  - every routing outcome: passed; failed to build, not QA; the previous round's failures; three in a row to the gate, and a page-less gate passing to ship (assumption 2); a pass resetting the count; a send-back at the gate resetting it; all untestable to the gate; a mixed round's note;
  - leaving the stage another way, which cancels the round and resumes the builder;
  - no parked session;
  - every `claims_invalid` case, including evidence confinement and planted files;
  - `verifier_changed_tree` for a moved HEAD, for a changed tracked file with no recorded start, and for a change on top of the builder's; the builder's unchanged leftovers passing;
  - the flag rules, and no skipping from build or from the verifier stage;
  - the fleet and show views;
  - the validator never judging the gate (assumption 3).
- `test/integration/claims.test.ts` runs through the CLI and a real daemon on the fixture workflow `build → verify (verifier) → ship`, with the fake harness's new `FAKE: in <stage> <step>` scripting the builder and the verifier apart:
  - **False fixture:** the verifier fails c2 with an evidence file. The run is back at build in the builder's own session (`run.relaunch` names it). Its task file carries the claim, the reason and the evidence path, and `show` lists round cr1 as failed.
  - **True fixture:** both claims pass. Ship starts in the builder's session, and the task delivers.
  - A tracked edit the builder leaves uncommitted: the launcher records its diff's hash as the round's `tree_sha`, and the verdict still routes the run to ship.
  - A verifier that commits is refused with `verifier_changed_tree`, and its round stays open.
- Assumption 1 (a relaunch resumes the session the run names, for Claude and Pi) was already proven by `test/unit/harness.test.ts`'s resume cases. The false fixture proves it end to end for Claude.
- No `CONTRACT_REVISIONS` bump: no launch mode or harness contract behaviour changed.
