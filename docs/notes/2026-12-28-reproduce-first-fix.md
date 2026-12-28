# Reproduce first: the fix workflow's build shows the bug before and after

- Status: done
- Open: not yet run by a live worker; count the `repro.stated` outcomes after a few weeks before making any rule stricter

Fails-before (docs/notes/2026-12-17-a-fix-s-4h.md) proves that a new test fails without the fix. Nothing showed that the reported symptom was ever seen. Now the `fix` workflow's build stage carries the `flowryn-bug-fix` skill, and its handoff must show the repro or say why there is none.

## The skill

`src/skills/bug-fix.ts` holds three parts: what the playbook's terms mean in Flowryn, the playbook, and the handoff shape. The playbook is pstack's `bug-fix.md`, copied unchanged (`src/skills/pstack/bug-fix.txt`, from github.com/cursor/plugins at commit 2f87c854). pstack is MIT licensed, copyright 2026 Lauren Tan; its notice is written beside every SKILL.md as `LICENSE-pstack`. A test holds the copy to the upstream file's SHA-256, so change our two parts, never hers. To take a newer version, replace the file and the hash, and read the "In Flowryn" part against it.

Any workflow can name the skill on a build stage: `{ id = "build", skill = "flowryn-bug-fix" }`. A `[workflows.fix]` table with its own stages keeps its own skills, and a run keeps the workflow it was opened with.

## The handoff

`## Done`, `## Deviations` and `## Risks`, plus `## Repro` in one of three forms:

````markdown
## Repro
Command: bun test test/unit/lease.test.ts
Before:
```
(fail) lease > a second grant is refused
```
After:
```
(pass) lease > a second grant is refused
```
````

- `Not reproduced: <what you tried, and the closest check you ran instead>`
- `Not a bug: <what the task is>`: `fix` is the default workflow of every code project, so many of its tasks have no bug. Without this answer workers would invent a repro.

## The check

`reproProblems` (`src/lifecycle/repro.ts`) is plain code. It refuses, with every problem at once: no section; no form or mixed forms; an empty `Command:`; a `Before:` or `After:` without a closed, non-empty fenced block; the same output in both; a reason that is a slot, `todo` or `none`. Labels are read outside fenced blocks only, so program output holding `After:` is output. For the same reason the placeholder check of the other extra sections leaves `## Repro` out.

- It is owed wherever that build stage ends: `stage begin`, `stage done`, and a delivery straight from build. It is owed again after a review sends the work back, and the send-back's commands carry `--handoff-file`.
- A premise owed too (docs/notes/2026-12-17-a-repeat-failure-67.md): one refusal names the problems of both sections.
- `[briefs] enforce = false` turns it off, along with the other brief and handoff checks. The skill still applies.
- When the call commits, `repro.stated` (`stage`, `outcome`: `reproduced`, `not_reproduced` or `not_a_bug`) is appended in its transaction, without the output. `flowryn show <task>` prints the newest one as `repro`. It blocks nothing.

## Limits

- Flowryn never runs the command: a worker can paste output it never saw. Fails-before stays the check that cannot be faked this way.
- A worker can call a bug "not a bug". The `repro` line makes that visible before a merge.

## Tests

- `test/unit/repro.test.ts`: each form, each refusal, labels and slots inside output.
- `test/unit/bug-fix-skill.test.ts`: the playbook's hash, the notice on disk, and the skill's own example against the check.
- `test/unit/stage-begin-handoff.test.ts`, `test/unit/panel.test.ts`, `test/unit/show-full.test.ts`: the refusals, the event, the send-back's flag, the `show` line.
- `test/integration/rich-briefs.test.ts`: a `fix` run refused without the section, then accepted.
