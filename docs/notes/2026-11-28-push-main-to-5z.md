# Push main to its remote after each landing

- Status: done
- Open: not run live yet; the leader sets `push_after_landing = "origin"` for appsec-signal after this merges
- Config: `[projects.<id>] push_after_landing`

A local-only project lands its batches (or queue entries) onto local main; until now the leader pushed main to GitHub by hand on its loop tick, so pushes waited 0 to 30 minutes. With this key set, flowrynd pushes main itself right after each landing, fast-forward only.

```toml
[projects.appsec-signal]
push_after_landing = "origin"   # the git remote; unset means off
```

The value is a git remote name (letters, digits, `.`, `_`, `-`, not starting with `-`); a URL, a refspec or a flag is refused as `config_invalid` when the daemon loads the config. `flowryn config` shows it under the project.

## What it does

`src/verify/landing-push.ts`, started at the end of each landing queue pass (`LandingQueue.pass`). Plain git through the daemon's bounded runners (`runBounded`: the fetch and the push have the queue's 120 s network deadline). The pass starts the attempt and never awaits it, so a landing never waits on, or fails because of, the push.

Each attempt event (`landing.pushed`, `landing.push_current`, `landing.push_held`) carries `landed_seq`, the newest `landing.landed` seq of the project read before the attempt reads main's tip. A project is due when a `landing.landed` event of one of its entries is newer than that. A batch of four lands four entries; one attempt covers them. A landing that lands while an attempt runs is not covered by it, so another attempt starts when that one ends. Each attempt:

1. Reads local `<default branch>`'s tip.
2. `git fetch --quiet --no-tags <remote> refs/heads/<branch>:refs/remotes/<remote>/<branch>` (no `+`: a rewritten remote branch fails the fetch rather than moving the tracking ref back).
3. Same commit: `landing.push_current` {project, remote, branch, landed_seq, head}; nothing to push.
4. The remote's branch not an ancestor of the tip (a PR merged on GitHub, or local main behind): no push, no merge; a hold (below).
5. Any path under `.remember/` (at the root or deeper) that the range's commits add or change, read the way the remember-push global law reads a push (`pushedPathsLogArgs`, `src/policy/global-laws.ts`): a hold. It is built in here, so it holds with no laws file.
6. `git push --porcelain --no-follow-tags <remote> <tip>:refs/heads/<branch>`: the exact tip checked, never `+`, `--force`, `--force-with-lease` or tags, never another branch. `landing.pushed` {project, remote, branch, landed_seq, from, to}, the pushed range (`flowryn timings` reads landed → pushed from it).

## Holds

A hold appends `landing.push_held` {project, remote, branch, landed_seq, why, line} with `why` one of `diverged`, `remember`, `error`, and opens one `landing_push_held` item (P1, actionable, wakes the leader while away):

- `web: main not pushed to origin: origin/main (abc12345) is not in main (def67890). Next: merge origin/main into main, then push.`
- `web: main not pushed to origin: its commits since abc12345 carry .remember/now.md; .remember/ never leaves this machine. Next: take it out of main, then push.`
- `web: main not pushed to origin: git push origin failed: <git's first line>. It tries again after the next landing.` (any fetch, read or push error; secrets redacted)

The item sits on the task and run of the newest landing the attempt covers, so under leader scopes only that task's scope sees it, with its whole line. That run's cleanup leaves it open (`src/lifecycle/landing.ts`); only a push or an up-to-date remote resolves it. One open item per project: a new hold with the same line keeps it, a different line replaces it, and a later push (or a remote found already at the tip, as after the leader pushes by hand) resolves it. A hold is never retried until the next landing: no loop against a down network or a refused credential.

## Not done here

Tag pushes (releases stay the leader's), merging a diverged remote, and other branches.

## Tests

`test/unit/landing-push.test.ts`, real git with a bare local repository as the remote: a fast-forward push and its event; several landings make one attempt; a landing during an attempt pushed when it ends; a diverged remote (item naming both heads, no push, pushed after the leader's merge and the next landing); `.remember/` at the root and deeper (refused); a push the remote refuses and a missing remote (item, no retry); an up-to-date remote resolving the item; the item on the newest landing's task and run, replaced on the next hold; in `test/integration/workers.test.ts`, the item kept open when its landed run is cleaned; the key unset; the queue pass returning while the push hangs; the exact push argv (no force, no tags); and the remote-name validation.
