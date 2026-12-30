# Workers edit files with Edit or Write, never a shell script

- Status: done

**Removed 2026-12-29** (docs/notes/2026-12-29-less-rigid-rules.md): Claude Code 2.1.358 runs these edits under bypassPermissions with no dialog, so scripts are allowed and the `script-edit` rule and its static denies are gone. The rest of this file records the old rule.

Workers kept editing files with `python3 - <<'EOF' … open(p,'w').write(s)` or `sed -i` in Bash. Claude Code cannot parse a file write inside such a script, raises a confirmation dialog nobody answers, and the run sits in `blocked_dialog` until the dialog auto-blocks (learning l90: three runs on 2026-11-27, again on 2026-11-28). A correction made twice becomes a check, so the toolkit hook now refuses the shape before any dialog.

## The rule

`script-edit` in `src/policy/toolkit.ts`, Claude workers only (a run token, harness `claude`). It refuses a Bash call that runs:

- `sed -i`/`gsed -i` (any form: `-i ''`, `-i.bak`, `--in-place`, `-ni`), `perl -i`/`-pi`, `ruby -i`;
- a python (any `python[N.N]`), node, bun, deno, ruby or perl script, inline (`-c`, `-e`, `-E`, `-p`, `--eval`, `--print`, in a flag cluster too, or `deno eval`) or a heredoc or pipe on stdin when the interpreter names no script file (`bun run -` and `deno run -` too), whose text writes a file: `open(p, 'w'|'a'|'x'|'r+'…)` as the second argument or `mode=`, perl's `open($fh, '>' …)`, `write_text`/`write_bytes`, `fileinput … inplace=True`, `writeFile[Sync]`/`appendFile[Sync]`/`createWriteStream`, `Bun.write`, `Deno.writeFile`/`writeTextFile`, `File.write`/`IO.write`/`binwrite`.

The refusal names the Edit or Write tool and says the dialog would block the run. It is plain pattern matching on the normalized line (`src/policy/shell.ts`); no model.

Passes on purpose: scripts that only read (`open(p)`, `open(p, 'r', encoding=…)`, `readFileSync`, `File.read`, `perl -ne`), a script file on disk (`python3 script.py`), a heredoc fed to a script file or a module (`python3 -m json.tool <<EOF`), and a `>` inside the script. False negatives are accepted: the dialog still auto-blocks. A `sed -i` on a backlog.md still names tasks-axi (the tasks rule runs first).

A leader and a Pi worker are not held to it: neither has the Claude dialog to block on.

## Static backstop

`workerBashDenies` (`src/policy/static.ts`) adds `Bash(sed -i *)`, `gsed -i`, `perl -i`, `perl -pi`, `ruby -i` and `ruby -pi` to a worker's per-run settings, for when the hook cannot run. The shared and leader layers do not carry them.

## Tests

- `test/unit/toolkit.test.ts` "rule: script-edit": the l90 command and each write shape denied, read-only scripts allowed, leader and Pi worker exempt, the exact reason.
- `test/unit/static-layers.test.ts`: the worker backstop prefixes.
- `test/integration/toolkit.test.ts`: one python heredoc write denied through the real `flowryn hook pre-tool`, and a read-only heredoc let through.
