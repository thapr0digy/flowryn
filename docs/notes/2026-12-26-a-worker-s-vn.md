# A session handoff never reaches main

- Status: done
- Open: no-mistakes still pushes the file to the PR branch before `deliver` refuses it; a `flowryn doctor` warning for a no-mistakes project whose `.gitignore` does not name it is a follow-up

On 2026-12-26 commit e6c6ec87 (`no-mistakes(document): correct how the laws step reports a timeout`, PR #388) put `.claude/SESSION.md` on main. A leader's `git pull --ff-only` then overwrote its own excluded, untracked handoff with that file: git replaces an ignored file when a pulled commit tracks it.

## Who committed it

Not the Flowryn worker and not a Flowryn delivery step. no-mistakes runs its steps in its own clone (`~/.no-mistakes/repos/<hash>.git`). That clone's `info/exclude` is empty, so the main checkout's `.git/info/exclude` line hiding `.claude/` does not apply there. An agent inside the pipeline wrote `.claude/SESSION.md` in its worktree, following the user's global "keep `.claude/SESSION.md` current" instruction. The file's own text says "the outer no-mistakes run owns the rest" and points at `~/.no-mistakes/evidence/`. The document step's commit then took every change in the worktree with it. no-mistakes is outside this repository, so the fix is on Flowryn's side.

## What changed

- The repository stops tracking `.claude/SESSION.md` and `.gitignore` names it. no-mistakes' clone reads the tree's `.gitignore`, so its agents can no longer commit it here. Only that file is ignored: other projects keep `.claude/skills/verify-*` tracked.
- The `deliver` gate refuses it in every project (`requireNoSessionHandoff`, src/lifecycle/delivery.ts). The check is the last step of the named-head gate (`verifyPrDelivery` and `verifyLocalDelivery`), so it runs for `--pr` and `--local` alike, on a head that gate has already verified. Refusals about the head itself (not on the remote, not the PR head) still come first. It lists the files HEAD adds or modifies since it left its base (`changedSinceFork(..., presentOnly)`, src/verify/changed.ts). If `.claude/SESSION.md` is among them, `deliver` refuses with `delivery_refused`, names the file and gives the fix: `git rm --cached .claude/SESSION.md`, add it to `.gitignore`, commit, push, deliver again. Removing the file passes. An unreadable diff (no merge base) is also refused and never passed.
- Every head that can merge has passed this check. A PR head that moves after delivery waits for a new delivery (src/reconcile/delivery.ts `headMoved`). The only head carried over without one adds nothing but clean merges of main, which no longer tracks the file.

## Rejected

- Extending the `remember-push` hook law: the hook sees a worker's own `git push`, never no-mistakes' push.
- A check in verify's laws step: it runs after delivery, and only for projects with verify steps.
- Writing no-mistakes' clone `info/exclude`: that is another tool's state, and a re-clone undoes it.
- A scanner for every ignored file: ignore rules differ per clone, so it would be neither small nor reliable.

## Limits

- The file stays in main's history. History is never rewritten, and the file holds paths and evidence locations, no secrets.
- The guard keeps the file from merging, not from GitHub: no-mistakes pushes the branch before the worker delivers.

## Pulling the commit that untracks it

A checkout that already pulled e6c6ec87 tracks the file. There, the pull that lands this change deletes an unmodified copy, and `git pull --ff-only` stops if the copy was modified. Once, before that pull:

```bash
cp .claude/SESSION.md /tmp/SESSION.md
git checkout -- .claude/SESSION.md
git pull --ff-only
mkdir -p .claude && cp /tmp/SESSION.md .claude/SESSION.md   # ignored from now on
```

## Tests

`test/unit/session-handoff-delivery.test.ts` drives both delivery gates (`verifyPrDelivery` with the fake GitHub, `verifyLocalDelivery`) against scratch repositories. A branch that adds the file is refused with the `git rm --cached` fix, and delivers once the file is removed. A branch that changes a copy its base tracks is refused, and one that removes that copy passes. A run on another base branch is compared with that base, not with main. Changes to other files pass, including another `.claude/` file and a `docs/SESSION.md`. A base that cannot be read is refused. The refusal cases fail at 7eee8f2c (no guard) and pass at HEAD.
