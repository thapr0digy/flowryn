# Cleanup survives a worker's SESSION.md and a slot already returned

- Status: done
- Open: not yet run live on a landed pool run (the treehouse answers were tried by hand on 3.1.8; the suite uses the stand-in)

Seen on a landed task (2026-12-05): the cleanup refused with `remove_failed` because `treehouse return` without `--force` met an untracked `.claude/SESSION.md` and could not ask (stdin at EOF, exit 3). The user's global CLAUDE.md has every Claude session, workers too, keep that file. After a hand `treehouse return --force`, the next cleanup refused again: `--if-lease-id` answered `lease precondition failed: worktree <path> is not leased`. Both now finish without a hand step. Plain code; no model.

## SESSION.md on landed work

The guard's verdict comes first, as before: it already skips untracked `.claude/` lines when judging dirtiness, and refuses unlanded work and any other change. Only when it allows, just before the return or removal (worker stopped, processes reaped, locks checked), the cleanup reads `git status --porcelain --untracked-files=all -z` once more. If every entry is exactly `?? .claude/SESSION.md` (`SESSION_BOOKKEEPING` in src/policy/landed.ts, beside the guard's `IGNORED_UNTRACKED`), the return is `treehouse return --force` (a git worktree: `git worktree remove --force`) and the step `session_bookkeeping_dropped` is recorded. One exact path, never a pattern:

| Worktree | Outcome |
|---|---|
| landed, only `.claude/SESSION.md` untracked | removed, forced; branch deleted |
| landed, `.claude/SESSION.md` and any other untracked file (even `.claude/notes.md`) | plain return, refused `remove_failed`, as before |
| landed, a tracked file changed | refused `dirty` by the verdict, as before |
| unlanded, only `.claude/SESSION.md` | refused by the verdict (`unpushed`, …), as before; an approved discard still forces it |

## A slot already returned

`returnSlot` (src/runtime/treehouse.ts) reads treehouse's exit 1 with `lease precondition failed: worktree <path> is not leased`, naming the slot's own path, as `alreadyReturned`. A slot another lease holds (`lease identity does not match`) still fails. The cleanup records `worktree_return:already` and, because the slot no longer holds the task's HEAD, judges the task's branch from the primary checkout (`judgeReturnedBranch` in src/policy/landed.ts, the same rules as a worktree that is gone) before deleting it. A landed branch is deleted and the cleanup succeeds; an unlanded one refuses and the branch is kept.

## Tests

- test/unit/treehouse.test.ts, "the cleanup's return path": each row above, a hand-returned slot with a landed branch (removed) and with an unlanded one (refused, branch kept), and a stand-in fidelity case for the "is not leased" answer (test/helpers/fake-treehouse.ts now gives it).
- fixtures/cleanup-order: `landed_session_bookkeeping_is_removed`, `landed_other_untracked_beside_session_refuses`, `unlanded_session_bookkeeping_refuses`. The already-returned case needs treehouse, which the fixtures do not have.
