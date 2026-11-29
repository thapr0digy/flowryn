# Parallel plan phases

- Status: done
- Open: not yet run on a live plan

Phase 4 of plan p169 (swarm stages). A plan can mark phases independent and say which files each changes; independent phases start together (each in its own worker slot, through the scheduler's grant), and two whose files overlap take turns. All plain code: parsing, set logic and path matching. No model is involved.

## Plan syntax

A plan a design hands in, whose first line (before the first `##`) declares the design task's own touches:

```markdown
touches: src/core/**

## Phase 2: Cart API
after: none
touches: src/api/**, src/db/schema.ts
Build the cart endpoints.

## Phase 3: Cart page
after: 1
touches: src/ui/cart/**
The page.

## Phase 4: Wire-up
after: 2, 3
Wire it together.
```

- `after: <n>[, <n>]`: the earlier phases this one waits for (default: the one before, as before). `after: none`: no phase of the plan; it starts as soon as the plan is approved. A plan filed behind outside blockers (`dispatch --blocked-by`) still waits for those.
- **Numbering.** In a plan a design hands in (`stage done --plan-file`), the design task is phase 1 and the first `##` section is phase 2, matching the `## Phase 2:` headings the design skill asks for and the numbers `phase.started`, waits and the board already show. In a plan filed with `flowryn plan`, phase 1 is the first section. `show <plan>` uses the same numbers.
- `touches: <glob>[, <glob>]`: repo-relative paths the phase expects to change. `*` and `?` match inside one path segment, `**` stands for whole segments, and a glob also covers everything under what it names (`src/db` covers `src/db/schema.ts`). At most 20 globs of 200 characters per phase; absolute paths, `.`/`..` segments, `\`, `[`, `]`, `{`, `}` and `!` are refused. Globs are only compared as strings; they never reach a shell, git or the filesystem.
- A `touches:` line before the first `##` declares the design task's own build; `flowryn plan` refuses it (no design task).

## When a phase waits for overlap

`phaseReadiness` (`src/lifecycle/stacks.ts`), the rule the scheduler, `dispatch --task`, `show`, the queue and the stuck-wait alarm all read, adds one check: a phase that declares touches is not ready while another phase of its plan, or the plan's design task, has a live run (not landed, cleaned, failed or cancelled) whose declared touches overlap. Its own blockers, direct or not, are skipped: it waits for them anyway, and a stacked phase's branch already holds their work. The scheduler walks phases in plan order, so of two ready phases that overlap the lower-numbered one starts first and the other waits for it to land. A side that declares no touches is never checked: plans without the new lines, and the corrections scout's independent checks, behave as before. Filing (`flowryn plan`, `stage done --plan-file`) returns a hint naming each pair that can run at once without both declaring touches.

`show <task>` and `show <plan>` say why: `queued, waits for <task> to land: its touches src/api/README.md overlaps src/api/**`. A touch wait is waiting, not stuck, so no `phase_blocked` alarm opens for it. The queue lists it as waiting on that task, and `dispatch --task` refuses it with `blockers_not_landed` until that task lands. Every phase number shown (`show`, the queue, `phase.started`/`phase.blocked`) uses the plan's numbering, where a design's own task is phase 1.

## Landing together

Nothing new: phases that deliver while the others wait in the landing queue fall into one batch under `[projects.<id>] batch_max` (`landing = "batch"`). With `batch_max = 1` they land one at a time.

## Show

`flowryn show <plan>` gains, per phase, `after` (phase numbers, or a task id for an outside blocker; `-` for none) and `touches`, and a `graph` field: the phases in waves (a wave's phases may run at once), each line `<n> <title> · after … · touches … · <where it is>`:

```
wave 1 1 phase-x-ab (design) · touches src/core/** · running · build working
       2 Cart API · touches src/api/**, src/db/schema.ts · running · build working
wave 2 3 Cart page · after 1 · touches src/ui/cart/** · queued, waits for …
wave 3 4 Wire-up · after 2, 3 · queued, waits for …
```

The approve line of a design gate that carries a plan says how many phases start on approval.

## Data

Migration 75 `plan-touches`: `plan_phases.touches` and `plans.source_touches`, JSON arrays, NULL when not declared. Recorded plans keep NULL and their stored blockers, so nothing about them changes. `home adopt` carries both columns. The `plan.filed` event gains `touches: true` when any phase declares them.

## Tests

- `test/unit/parallel-plans.test.ts`: glob overlap (exact for `*`, `?`, `**`, subtree rule), glob refusals, `after: none`, the numbering in design and leader plans, unchanged blockers for plain plan text, the overlap wait by run state, the design task's own touches, own blockers (direct or not) skipped, the graph, the approve line and the filing hint.
- `test/integration/parallel-plans.test.ts`: two independent phases of one plan start before either delivers and land in one batch; two whose touches overlap take turns, the second starting only after the first's landing, with no wait alarm.
