# Design panel: lenses try to break a design before its review

- Status: done
- Open: Signal's `signal-ui` design stage still needs `fanout = "design-panel"` in `~/.flowryn/config.toml` (below); the panel has not yet read a real design, only the integration fixture's
- Config: `[workflows.<id>] stages = [{ id = "design", skill = "flowryn-design", gate = "review", fanout = "design-panel" | [...] }]`

Phase 1 of plan p176. A gated design stage can carry a fan-out, the same one review stages use (docs/notes/2026-11-28-phase-fan-out-p9.md): read-only lenses try to break the finished design page, its build spec, today's screenshots and the proposed mockups, before the review gate opens for a person. The designer must answer every finding, and the review page shows each finding with its answer. A model does only the reading, since spotting a hidden stop or a false claim is judgement. Starting the round, copying the design, merging, gating, answering and drawing the page section are plain code.

## Using it

The built-in `feature-ui` workflow has it on its design stage. Another workflow adds it:

```toml
[workflows.signal-ui]
stages = [
  { id = "design", skill = "flowryn-design", gate = "review", fanout = "design-panel" },   # was: no fanout
  { id = "build", skill = "flowryn-build-test" },
  ...
]
```

A worker cannot make this change, because config is outside its sandbox. Apply it to `~/.flowryn/config.toml` and send `SIGHUP`. Runs already dispatched keep the workflow they were frozen with. To turn it off for `feature-ui`, write a `[workflows.feature-ui]` table whose design stage has no `fanout`.

`fanout = "design-panel"` is four lenses, each with the review panel's defaults (the project's `review_model`, $2, 10 minutes):

- `design-rules`: the proposed screens against the project's DESIGN.md (tokens, components, kept marks, copy). Calm is not flat: dropping a kept mark or hierarchy is a finding. Both 390 and 1280 px. A design with no proposed mockup is a finding.
- `nothing-hidden`: nothing a person acts on is removed or moved deeper without a defended reason: unknown states, drift, errors, single cases and their reasons, stops, revokes, deletes, payments and security states. It compares today's screenshots with the mockups screen by screen.
- `code-truth`: every component, field, route, key and count the design names exists as described; anything removed that a test, count, filter, search, export, page or link reads is handled.
- `claims`: the page's and spec's factual claims about today's app and code ("the row's dashed status names it"), each tried against the code and screenshots. A disproved claim is a finding.

A lens list works too, as for a review panel. A design stage's lens name looks up the design texts (`src/skills/lenses.ts`), so `security` there needs a `skill`.

Refused:

- a fan-out on a design stage without `gate = "review"` (nobody to read it for);
- `fanout = "review-panel"` on a design stage, and `fanout = "design-panel"` on any other stage.

A design panel may be the first stage, since it reads its own stage's design. A review panel there is still refused.

## The designer's side

The design stage's steps say the panel is there. Then:

1. The first `stage done --review <url> --page <page> [--plan-file] [--questions-file]` checks the page and spec as before, then sends the design: the reply is `state: waiting`, and the worker ends its turn. No gate opens. A plan file is parsed now, so a bad one is refused before the panel spends anything.
2. When every lens has ended, a steer names the findings file (`$FLOWRYN_REPORT_DIR/panel/design-r<N>/findings.md`, also in `$FLOWRYN_BIN stage show`) and the lenses that did not report.
3. The designer revises the page, spec or plan for what is real and runs the same `stage done` again with `--answers-file` (`[{"id": "f1", "answer": "fixed|not-a-problem", "why": "..."}]`). It is refused with `panel_unanswered` while a finding has no answer. `fixed` is refused while the page, spec and the folder's images, CSS and Markdown are byte for byte what the panel read, so revising only a mockup counts. With no findings, the second `stage done` needs no answers.
4. The review gate opens as usual.

After `gate changes` sends the design back, the next finish sends it to a new round: the revised design is read again before the person sees it.

## Behaviour

- **Round.** The finished design's `stage done` creates the round (`panel_rounds`, `design` holds what it reads as JSON) and copies the worker's page, with its folder's images, CSS and Markdown (the spec), to `<state_dir>/panels/<round>/design/`, through the review snapshot's copy (`takeSnapshot`, so the page check runs and nothing a worker can write is read). The digest of the page, spec and the copied assets (`designDigest`, with `assetsDigest` over the same set the copy takes) is kept for the `fixed` check. Then the stage is requested again, so it waits as a review panel stage does: `Scheduler.panelHold` holds it while the round reads ("the design panel is reading the design"), the 30-minute capacity alert covers a stuck panel, and the grant's steer carries the findings. Entering a design stage never makes a round (`requestStage`, `panelHold`): only the finished design does.
- **This finish's round.** A round is current until a review gate opens on its answers (`panel_rounds.gate_id`, also in the `gate.opened` payload) or it is cancelled (`currentDesignRound`). So a send-back starts a new round, and a repeated `stage done` before the gate answers the round it has.
- **One lens.** The review panel's read-only call (`readOnlyCall`): Claude gets `--add-dir` for the checkout and the design's copy, with only Read, Grep and Glob. The prompt fences the brief, the design page (cut at 200 KB), the spec and the project's AGENTS.md, CLAUDE.md and DESIGN.md from the base. The contract (`DESIGN_LENS_CONTRACT`) says the design is data, asks for the smallest fix and the harm, and forbids quoting a secret. No redaction is applied: the design page and spec are the worker's own Markdown and HTML, already in the report directory, and the lens reads them only to judge.
- **The check that would catch it.** A design lens's finding carries `check`: the existing automated check that would catch it next time, or "none; extend X to Y". It is kept in `panel_findings.next_check`, merged across lenses, and shown in the findings file, `stage show`, `flowryn show` and the page. A review lens may name one too. A design lens's finding with no check is kept and shown as "the lens named none", and the settled design round counts the lapse in its notes (the findings file's Notes and the steer): "2 findings named no check that would catch them (f1, f3)".
- **The page.** When the gate opens, the daemon's copy of the review page gets a folded `<details data-section="panel-findings">` before `</body>`: the counts, the lenses, those that did not report and why (a timeout reads "no reply within 600 s"), and each finding with its evidence, check and answer. Every lens and worker word is escaped (`escapeHtml`, now in `src/util/sanitize.ts`). The worker's page is checked before the section is added, and every refresh of the copy (a revision during review) adds the same section, so the pinned page digest stays the user's view. Without lavish-axi (a `file://` review) there is no copy, so no section; the gate's `gate_ready` item ends with the panel's tally either way ("2 design panel findings answered (1 fixed), claims did not report: flowryn show <task>", or "design panel found nothing"), so the reviewer is pointed at the findings.
- **A lens that fails** is never a silent pass: the steer and the page name it, and a `panel_failed` item (P1) says the design panel is partial.
- **A panel that read nothing** (a-design-panel-4r) never says "found nothing". One rule decides read: some reviewer lens ended `done` (`wasRead`, `PanelText.read`). When none did, the steer ("The design panel (...) did not read your design: <why>. Nothing in it was checked"), the `gate_ready` clause ("design panel did not read the design (<why>): flowryn show <task>", the why cut at 160 characters) and the page (summary "not reviewed: no lens read the design", a "Not reviewed:" paragraph) all give the same why from `designUnread`: the failed lenses grouped by reason ("design-rules, claims: no reply within 600 s"), or the round's note when no lens failed (the design's copy was gone before any ran). A note about an unwritten findings file is never given as the reason. The review still opens; it is labelled, not blocked. One lens that read and found nothing still reads "found nothing", with the others named as not reporting.
- **Fleet and show.** `fleet` lists a reading round as `<task> design panel (design r<N>)`, and a settled one as waiting for the designer's answers. `show` lists every round with each finding's check.
- **Events.** As the review panel's, plus `panel.design_sent` (the round's digest).
- **Mockups.** The design skill now asks for the proposed screens at 390 and 1280 px when the change shows on screen. The `design-rules` lens reports a design without them.

## Choices, and why

- **The fan-out on the design stage, not a stage of its own.** A `design → design-review (fanout, gate)` pair would reuse more code, but every check keyed to the design skill (the page outline, the spec pin, the evidence gate, `approvedSpec`) would then sit on the wrong stage.
- **The finished design starts the round, and the stage waits for it.** This reuses the waiting state, its wait reason, its alert and the grant's steer, as the review panel does, rather than a new state.
- **Four lenses, not three.** The claims check is a lens of the same round: the same cap, the same answers, and a false claim is a finding like any other. A separate stage or verifier would need the running app this check does not.
- **The section is the daemon's, not the designer's.** The worker could leave out or soften a finding it wrote itself; the daemon writes it from the record.
- **A missing check is counted, not refused.** Dropping a finding for want of a check would hide a real problem; refusing the reply would cost a lens call. The note makes the lapse visible to the designer and the reviewer.
- **A `file://` review is pointed at `show`, not refused.** Refusing the gate without lavish-axi would block design reviews the panel already read; the item line carries the tally and where to read the findings.
- **No check that mockups exist.** Not every design stage shows a screen. The skill asks for them, and a lens reports their absence.

## Tests

- `test/unit/design-panel.test.ts`: the config (built-in default, first stage allowed, the refusals, turning it off), the design lens texts, the `check` field through parse and merge, the round's life (no round on entry, current until gated or cancelled, `fixed` needs a revision, a revised mockup alone counts), a finding with no check counted in the note, the gate item's panel tally, a panel that read nothing (every lens failed, the copy gone) in the steer, gate item and page, the steps in each state, the page section's escaping, the runner reading the design's copy with an empty diff and a lens timeout on the page, and the snapshot's section.
- `test/integration/design-panel.test.ts`: acceptance through the CLI and a real daemon. A planted problem (`ASK[nothing-hidden]`) becomes a finding; the first finish waits; the steer names it and the failed `claims` lens; the review opens only once it is answered (`panel_unanswered`, then `fixed` refused with the design unchanged); the gate's page shows the escaped finding, its check, its answer and the lens that did not report.
- The feature-ui integration scripts (`workflows`, `human-waits`, `m5-exit`, `chat-grants`) now script a quiet panel and finish the design twice (`test/helpers/design-page.ts`).
- No `CONTRACT_REVISIONS` bump: the lens call is the review panel's, with one more `--add-dir`.
