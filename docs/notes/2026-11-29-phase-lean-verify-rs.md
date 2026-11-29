# Lean verify steps suggested by stack

- Status: done

Phase of "Flowryn keeps what we learned" (plan p170): a project with no `verify` steps now gets a lean block for its stack, so a fresh `flowryn project add` comes with a merge gate to paste instead of a fixed Bun snippet. The suggestion is printed, never written: config.toml stays the user's, and a project that already has `verify` steps sees nothing new.

## Where it shows

- `flowryn project add` on a code project with no `[projects.<id>] verify`: the reply carries `stack` (such as `go, npm (ui)`, or `unknown`) and `verify_suggestion`, the `[projects.<id>]` block, with a hint to add it to config.toml and reload the daemon. A notes project, or one whose config already has steps, replies as before.
- `flowryn verify` on a project with no steps: its `not_configured` error prints the same block (it used to print one Bun block for every stack; `verifySnippet` is gone).

Both come from `suggestProjectVerify` in `src/verify/recommended.ts`, which reads the checkout's top level and the daemon's PATH.

## What it suggests

| Stack (detected by) | Steps | Why |
|---|---|---|
| Go (`go.mod`) | `gofmt -l` of the changed `.go` files, `go build ./...`, then `go test` of the changed packages only (a package that only lost a file, deleted or moved away, included); the format and test steps run only when a `.go` file changed (`when_changed = ["**/*.go"]`). Files under `testdata/` are left out, and `go list -e` drops folders `go test` would refuse (a build-tag-only `tools/`, a nested module) | Format, build and the tests the change touches; a full `go test ./...` is the slow part of a merge gate and catches little the changed packages miss. |
| Bun (`package.json` + `bun.lock`/`bun.lockb`) | `bun install --frozen-lockfile`, the package's own `format:check`/`fmt:check`, `typecheck`, `lint` and `build` scripts where defined, then `bun test --changed=<base>` | The repository's own scripts are its checks; `bun test --changed` runs only the tests the change's import graph reaches. |
| npm, pnpm, yarn (`package.json` + their lockfile) | install with the lockfile, the same scripts, and a comment that no changed-only test run is known | No full suite by default: the user adds a changed-only runner (such as `vitest --changed`) rather than the gate running everything. |
| A UI folder (`ui/`, `web/` or `frontend/` with `package.json` and a lockfile) | `cd <dir> && <install> && <run> build` (or `typecheck`), only when a file under `<dir>/**` changed | A separate front end is checked only when it changed. |
| Every repository | `gitleaks git --redact --no-banner --log-opts=<base>..HEAD` | Secrets in the change's commits fail the gate locally, before a push. |
| None of the above | gitleaks alone, and a comment naming what to add | The block is still a valid gate; the comment says what is missing. |

The checks that do not depend on each other (format, build scripts, gitleaks) form one parallel group; install comes first, tests and the UI build after.

`<base>` is `origin/<default branch>` for a project with a remote, and the local default branch for one without (`verifyBase`). A verify worktree shares the project's refs, so both resolve there.

## Choices

- **gitleaks is always a step.** When it is not on the daemon's PATH, the block says so in a comment above `verify` and keeps the step, so a verify fails on the missing binary instead of passing without the secrets check. The daemon's launchd PATH includes `/opt/homebrew/bin` and `/usr/local/bin`.
- **Scripts by name, not guessed commands.** A JavaScript package's checks are the scripts it defines; a package without a format script gets a comment rather than a formatter the repository does not use.
- **An unparseable `package.json` is reported.** Its package still counts (by lockfile), with no scripts and a comment saying why.
- **Detection needs a lockfile.** A `package.json` without one names no package manager, so the frozen install could not be suggested; such a repository is reported as having no known stack.
- **No new config.** The suggestion is text; nothing reads it at runtime, and the steps a project runs are still only its `[projects.<id>] verify`.

## Tests

`test/unit/verify-suggest.test.ts`: a Go, a Bun/TypeScript and an unknown repository each parse back (through the real config parser) to the expected steps; a missing gitleaks is reported and its step kept; a UI folder gets a `when_changed` build; no suggestion holds a full-suite step; the Go format and changed-packages steps run with real `go` and `gofmt` in a git checkout, name each changed package once and skip testdata, build-tag-only, nested-module and removed folders, and keep a package that only lost a file by deletion or a move; an invalid `package.json` is reported; `project add` replies with the suggestion on a fresh config and exactly as before when the config already has `verify` steps.
