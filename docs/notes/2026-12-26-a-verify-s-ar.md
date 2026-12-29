# Go tests Flowryn runs are stopped only by the step's deadline

- Status: done
- Open: steps a project wrote itself (config.toml) keep go test's default until edited

Verify v3747 (Signal PR #834) sent an auto-merge back because its fails-before step's `go test ./cmd/signal` hit go test's own default `-timeout` of 10 minutes at a machine load near 30. The step itself allowed 20 (`verify_step_timeout_min`), and the same package had passed at that head in 528 s. Go's alarm panics and exits 1, which the step reads as a failing test: at the head a refusal, and at the merge base it could even pass as proof.

## The change

- `planPath` (`src/verify/laws.ts`), which builds the go test argument list of one enforcer or test file, adds `GO_TEST_NO_OWN_TIMEOUT` (`-timeout=0`): `go test -count=1 -timeout=0 [-run ^(A|B)$] ./<pkg>`. The fails-before step and the weekly laws re-prove run it. The laws step's shared run per package (`goBatchArgv`, docs/notes/2026-11-27-phase-the-laws-ib.md) carries the same constant. `0` turns go's alarm off, so the only deadline is the step's, enforced by `runBounded`; a run that reaches it is reported as "timed out", never as a failing test: `runOne` reads it as void for fails-before and the re-prove, and the laws step fails the row with that reason. The displayed command (`go test ./<pkg>`) is unchanged, so stored results read the same.
- The changed-packages step `suggestVerify` (`src/verify/recommended.ts`) suggests for a Go project now ends `go test -timeout=0 $pkgs`, from the same constant.

## Choices

- Off, not the time left: a go-side alarm set just under the deadline fires at almost the same moment and still reads as a failing test. One deadline is enough.
- No config key: the step's deadline already exists, so there is nothing to configure.
- A hung test now runs to the step's deadline and loses go's goroutine dump; the step's summary never showed it.

## Tests

- `test/unit/fails-before.test.ts` "a Go package's test runs with go test's own 10-minute alarm off": the fails-before argv at the head and at the base carries `-timeout=0` (fails without the change).
- `test/unit/laws.test.ts`, `test/unit/reprove.test.ts`: the laws and re-prove argv; `test/unit/verify-suggest.test.ts`: the suggested step, run through a shell.
