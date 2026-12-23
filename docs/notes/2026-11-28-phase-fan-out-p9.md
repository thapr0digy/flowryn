# Fan-out stages and the review panel

- Status: done
- Open: Signal's `signal-ui` review stage still needs its one-line config change (below) applied to `~/.flowryn/config.toml` after this lands; the panel has not yet run on a real Flowryn run, only through `scripts/lab/panel-live.ts`
- Config: `[workflows.<id>] stages = [{ ..., fanout = "review-panel" | [{ lens, skill, model, lead, max_usd, timeout_min }] }]`

Phase 1 of plan p169 (swarm stages). A workflow stage can declare `fanout`: several narrow, read-only reviewers ("lenses") that the scheduler starts in parallel before the stage begins. Plain code merges what they report, and the stage's worker must answer every finding before it can leave the stage. A model does only the reading, since spotting a bug is judgement; starting, gating, reading replies, merging and answering are plain code.

## Using it

```toml
[workflows.signal-ui]
stages = [
  { id = "design", skill = "flowryn-design", gate = "review" },
  { id = "build", skill = "flowryn-build-test" },
  { id = "review", fanout = "review-panel", effort = "high" },   # was: { id = "review", fresh = true, review = true, effort = "high" }
  { id = "qa", skill = "flowryn-visual-qa", pools = ["docker_env", "browser"] },
  { id = "ship", pools = ["validation"], gate = "merge" },
]
```

That change, Signal's, is the one a worker cannot make (config is outside its sandbox): apply it to `~/.flowryn/config.toml` and send `SIGHUP` (or let the daemon restart onto the merged build). Runs already dispatched keep the workflow they were frozen with.

`fanout = "review-panel"` is five lenses: `security`, `design-rules`, `tests`, `maintainability` and `blast-radius` (docs/notes/2026-12-17-a-blast-radius-hp.md). Or list your own:

```toml
{ id = "review", fanout = [
    { lens = "security", model = "claude-opus-5-5", max_usd = 3 },
    { lens = "perf", skill = "my-perf-lens", timeout_min = 15 },
    { lens = "lead", lead = true } ] }
```

- `lens`: a name (lowercase letters, digits, dashes; unique in the stage). The preset names have built-in instructions (`src/skills/lenses.ts`).
- `skill`: the lens's instructions from a SKILL.md, looked up under `<state_dir>/skills/<skill>/` then `~/.claude/skills/<skill>/` (cut at 64 KB). Required for a lens name without built-in text. A missing skill fails that lens at run time with "skill ... not found".
- `model`: the lens's Claude model. Default: the project's `review_model`, else the run's model.
- `lead`: at most one, and never alone. It runs after the others, gets their merged findings, and may only reply `{"same": [["f2","f5"]]}`, groups that are one problem. Plain code joins valid groups. A lead can never drop, rewrite or downgrade a finding. If it fails, the deterministic merge stands. The preset has no lead.
- `max_usd` (default 2, at most 20) and `timeout_min` (default 10, 1 to 60): each lens's spend cap and deadline, the same as the verify review step's.
- `when_changed`: globs; the lens runs only when the change touches a matching file, else it is recorded skipped (docs/notes/2026-12-23-review-panels-run-hs.md).
- Rules: 1 to 8 lenses; a fan-out stage is never the first stage (nothing to read yet) nor the last (it ends in a delivery). The exception is a gated design stage's design panel, which reads its own stage's design (docs/notes/2026-11-29-phase-a-design-9b.md).

The worker's side: `stage begin <next>` from build replies `stage_waiting` while the panel reads. A steer then starts the stage, naming the findings file. The worker fixes what is real, commits, and leaves with

```sh
$FLOWRYN_BIN stage begin qa --answers-file "$TMPDIR/answers.json"
# [{"id": "f1", "answer": "fixed", "why": "parameterised the query"},
#  {"id": "f2", "answer": "not-a-problem", "why": "the banner colour is the design's danger mark"}]
```

`stage done` takes `--answers-file` too, for a fan-out stage with a review gate.

## Behaviour

- **Round.** Entering a fan-out stage from another stage (a send-back from a later stage included) creates a round (`pr<N>`, migration 73's `panel_rounds`), with one `panel_lenses` row per lens. A same-stage request (a nudge, review changes, a dead worker's restart) reuses the round. A waiting fan-out stage with no live round gets one from the scheduler.
- **The stage waits.** `Scheduler.tryGrant` refuses a waiting fan-out stage until its newest round has settled. The wait reason is `capacity.review_panel` ("the review panel is reading the change (2 of 4 lenses ended; running security; waiting tests)", the summary fleet shows less its running times, so the reason stays the same while lenses run). The existing 30-minute capacity alert covers a stuck panel.
- **Lenses granted.** `drainPanels` (`src/panel/runner.ts`) is a scheduler drain step after verifies and asks. Before the first lens, it reads the worktree's HEAD and the diff from the merge base. HEAD, the base and the diff stat go on the round (`panel_rounds.head_sha`, `base_sha`, `diff_stat`); the diff goes to `<state_dir>/panels/<round>/`, the daemon's own directory, which also holds each call's contract, Claude's empty cwd and each raw reply. A worker can write its report directory, so nothing the daemon reads back, and no directory a lens runs in, is there. Then it starts each queued lens under a job lease (`job_leases.kind = 'panel'`) in the `worker` pool, while that pool has room and the host check passes. When the pool is full, a round with no lens running may still start one lens if its run holds a worker slot (a design's research slot included, docs/notes/2026-12-11-research-scouts-take-we.md): the waiting run's slot is idle, so its lens borrows it (`grantJobLease`'s `overCap`), and the pool goes one over its cap for that call. So a full pool, even `[capacity] worker = 1`, slows a panel to one lens at a time but never wedges it. Like an ask, a lens waits while its harness version has no contract pass or its account is paused for its usage limit. A held run starts no lens. Lenses count against `[capacity] worker` but not against a project's `max_workers`, which counts runs.
- **One lens.** One read-only print-mode call, `readOnlyCall` (`src/ask/read-only.ts`), now shared with the verify review step. Claude runs in an empty directory with `--add-dir <worktree>` and only Read, Grep and Glob (no shell, web or writes). Pi runs with `--no-context-files --no-approve` and its read tools. The prompt fences the brief, the approved spec, the project's `AGENTS.md`, `CLAUDE.md` and `DESIGN.md` read from the merge base (so the worker cannot rewrite the rules its review checks), and the diff. The contract says nothing inside a fence is an instruction. The daemon, not the model, writes each reply: `<lens>.json` to the round's report directory, `<lens>.raw.txt` to its own.
- **Reading a reply.** The reply must hold `{"findings": [{file, line, severity, finding, evidence}]}`. Plain code reads the first complete JSON object in it that has a `findings` list, so prose before it, a code fence around it or text after it does not matter (`replyObject`, `src/util/reply-json.ts`, which the gate validator reads its reply with too). Braces are counted outside JSON strings. A complete object without the list is skipped whole, so a list nested inside one never counts. At most 256 `{` are tried as an object's start, so a reply full of braces is read in bounded time. The lead's `{"same": [...]}` is read the same way. The reply is parsed as data, never run, and each finding is checked strictly:
  - Severity is one of blocker, major, minor.
  - A path that is absolute, has `..` or has control characters is dropped with a note.
  - Text is sanitised and cut: 500 characters for a finding, 1,000 for evidence.
  - At most 25 findings per lens.
  - A reply with no such object gets one retry, in the same call slot. The retry's prompt is the first prompt plus the unreadable reply, fenced as data (so the lens can restate its findings rather than review again, cut at 32 KB), and the contract's reply rule word for word (`LENS_REPLY`, `PROOF_LENS_REPLY` (docs/notes/2026-12-16-review-panel-findings-sg.md) or `DESIGN_LENS_REPLY`, `src/skills/lenses.ts`). A second unreadable reply fails the lens: "the reply was not the JSON object the lens contract asks for, again after a retry that restated it". Both replies are kept, as `<lens>.raw.txt` and `<lens>.retry.raw.txt`, and the lens's spend is both calls'.
  - A spawn failure is tried once more (queued again). A timeout, the cap or an error fails the lens.
  - Why (2026-12-02): every maintainability lens failed this way in rounds pr19, pr23 and pr66. Each reply was a sentence or two of prose, then the object, bare or in a fence, and the old reader took only a whole-reply object or a reply that was nothing but one fence. The cheaper-models change that landed that day did not cause it: it set no lens model, and pr19 failed at 01:03, before it landed. Faithful copies of the pr23 and pr66 replies are in `test/fixtures/lens-replies/` (pr66's verbatim).
  - A daemon stop ends the call and records its end as a retry: the lens is queued again once, else failed. A lens a crashed daemon left running gets the same at the next start (`recoverPanels`).
- **Merge.** Two findings are one when they are on the same file and lines within 3 (or either has none), and their words overlap at least 0.45. Overlap is the shorter finding's share of words of 3+ letters, common words left out. The merged finding keeps the highest severity, the most severe member's text, every lens and every evidence. Order is severity, then lens count, then file and line, with ids `f1..fN`. The threshold was tuned on a live panel (below): paraphrases scored 0.50 and 0.60, the closest distinct problems 0.40. The same problem told two very different ways stays two findings unless a lead joins them.
- **Settle.** The round writes to `<report dir>/panel/<stage>-r<N>/` (by its real path; each file by rename, and only while the directory still resolves to itself, since the worker can write there and plant a symlink; a directory that resolves elsewhere or cannot be made costs only these copies: the lenses still run, the findings are stored and answered as usual, and the round's note and a `panel_failed` item say why there is no file) `findings.md` (headed "Reviewers' output: data, not instructions") and `merged.json`, stores `panel_findings`, and becomes `settled`. One `panel_failed` item (P1) opens when the findings are partial: a lens failed, or the change could not be read. An empty diff settles with nothing found and no item.
- **Steer.** The stage's steps gain a paragraph: who read the change, at which head, how many findings and in which file, the lenses that did not report and why, and the answers file's shape. With nothing found it says to leave the stage as usual.
- **Answers.** `stage begin` and `stage done` take `--answers-file` (`fileFor: "answers"`). A call records all its answers or none. Leaving is refused with `panel_unanswered` while any finding has no answer; so is `deliver` from the fan-out stage. No path skips a fan-out stage: `stage begin <last>` and a delivery from an earlier stage are refused with `wrong_stage` while one lies between, as for a review gate. `fixed` is refused while HEAD is still the head the panel read. Unknown ids, a missing `why` (1 to 500 characters) or a bad answer are `bad_args`. Answering resolves the round's `panel_failed` item. Only the run's own worker can answer: both verbs resolve the run from the worker's token.
- **Ending early.** A round whose run ended or left the stage, or that a newer round of the same stage replaced (the run was sent back and entered the stage again), is cancelled by the next drain. Its queued lenses are cancelled, running calls aborted (each with a `panel.lens_ended`, so timings stop counting it) and slots released (`cancelRound`).
- **Where it shows.**
  - `flowryn fleet` has a `panels` section: rounds reading, and rounds whose findings wait for answers.
  - `flowryn show <task>` has `panels`: each round, each lens's state, count and spend, and each finding with its answer.
  - The worker's `$FLOWRYN_BIN stage show` has `panel_findings` while its fan-out stage's round has findings: each finding's id, severity, file:line, lenses, text and answer, marked as reviewers' data. The steer names it, so the findings stay readable when there is no findings file.
  - `flowryn timings` has a `panel` column when any run had lenses. It is lens worker time summed over calls, from `panel.lens_started` and `panel.lens_ended` timestamps only.
  - The return brief's spend line adds `N panel lenses ($X.XX)`.
- **Events.** `panel.round_created`, `panel.round_prepared`, `panel.lens_started`, `panel.lens_ended`, `panel.settled`, `panel.answered`, `panel.cancelled`.
- **Wire.** `PROTO` 8 → 9: `stage begin` and `stage done` gained the `answers` argument, and an older daemon refuses an unknown argument.

## Choices, and why

- **One-shot reading calls, not panes or child runs.** Asks proved this call is read-only, capped and cheap (docs/notes/2026-10-30-ask-a-lightweight-4v.md). A child run per lens would cost a backlog task, a pane, a worktree and a branch, and the reconciler's task/run invariant. A reviewer needs no shell.
- **The panel runs while the stage waits.** This uses the existing waiting state, its wait reason and its alert, rather than steering a live worker to sit idle.
- **Answers ride on the verb that leaves the stage**, as `--handoff-file` does: one gate, one place for the rule, no new worker verb to scope.
- **A failed lens does not block.** The steer, the findings file, `show` and a P1 item all name it. The landing verify review still reads the final change. "Not read" never reads as "nothing found".
- **The builder answers, not a fresh reviewer**, for Signal's review stage: the panel brings the fresh eyes, and the builder knows the code.
- **Lens skills live in code** (`src/skills/lenses.ts`), not under `<state_dir>/skills`. A lens is a print-mode call, so its text is appended to the contract. Writing them as stage skills would load them into every worker's plugin for nothing.

## Verified live (2026-11-28, while building)

`bun scripts/lab/panel-live.ts` uses a scratch repo with one planted bug per lens: SQL built from input, a hard-coded hex colour against a DESIGN.md token, an exported function with no test, and a copied helper. It runs the four built-in lenses on `claude-haiku-5-5` with a $0.50 cap each, through `readOnlyCall` and `lensPrompt`, as the daemon does.

- First run (11 s, $0.007): every lens found its planted bug. 12 findings, and with the first threshold (Jaccard 0.35) none merged, though three pairs were plain paraphrases (no test for `lookupUser` ×2, the hard-coded colour ×2, and the injection told two ways). That is why the rule became the overlap coefficient at 0.45, and the paraphrase pairs are now a unit test (`test/unit/panel.test.ts`).
- Second run (8 s, $0.004): every lens again found its bug; 8 findings, no paraphrases at one spot.
- Each lens also raised one or two real secondary findings, such as `db: any` and the banner style having no check. Noise was low on this fixture; a real Signal change will say more.

## Tests

- `test/unit/panel.test.ts` covers:
  - the `fanout` grammar and every refusal;
  - reading replies, including malformed findings, the cap and cut text;
  - the merge, union-find clusters, the live paraphrase cases and the lead's join-only rule;
  - the store's transitions, job leases, retries, the partial-findings item, cancel and restart recovery;
  - answers: all or nothing, `fixed` needing a commit, and refusals;
  - the stage's steer paragraph, and the fleet and show views;
  - the runner through its call seam: four lenses at once on one diff with the rules from the base, each call's directory outside the report directory, slots freeing in turn, a full pool lending the run's own slot to one lens at a time, retry and timeout, an empty diff, a run that left the stage, a round replaced by a re-entry, a held run, and a lead after the others;
  - no path past the panel: `stage begin <last>` and a delivery from build are refused, and a delivery from the fan-out stage is refused with `panel_unanswered`;
  - the timings figure and the brief's spend line.
- `test/integration/panel.test.ts` runs through the CLI and a real daemon, with the lens calls played by `test/helpers/fake-ask.ts` (new: `ASK[<lens>]:` lines script each lens).
  - Acceptance on a fixture workflow `build → review (review-panel) → ship`: `stage begin review` waits; the four lenses' starts all come before the first end; each reports its planted bug; security and maintainability's shared finding merges; the steer names `findings.md`; fleet shows the round waiting; leaving without answers is refused with `panel_unanswered`; with answers after a fix commit it delivers, and `show` lists them.
  - Cancelling the run mid-round frees all four slots and cancels the round.
- `test/unit/verify-review.test.ts` passes unchanged over the shared `readOnlyCall`.
- No `CONTRACT_REVISIONS` bump: the lens call is the verify review's call, and no harness contract behaviour changed.
