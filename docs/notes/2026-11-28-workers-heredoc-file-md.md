# Workers edit files with Edit or Write, never a shell script

- Status: done

**Removed 2026-12-29** (docs/notes/2026-12-29-less-rigid-rules.md): Claude Code 2.1.358 runs these edits under bypassPermissions with no dialog, so scripts are allowed and the `script-edit` rule and its static denies are gone. The rest of this file records the old rule.

Workers kept editing files with `python3 - <<'EOF' … open(p,'w').write(s)` or `sed -i` in Bash. Claude Code cannot parse a file write inside such a script, raises a confirmation dialog nobody answers, and the run sits in `blocked_dialog` until the dialog auto-blocks (learning l90: three runs on 2026-11-27, again on 2026-11-28). A correction made twice becomes a check, so the toolkit hook now refuses the shape before any dialog.

## The rule

`script-edit` in `src/policy/toolkit.ts`, Claude workers only (a run token, harness `claude`). It refuses a Bash call that runs:

- `sed -i`/`gsed -i` (any form: `-i ''`, `-i.bak`, `--in-place`, `-ni`), `perl -i`/`-pi`, `ruby -i`;
- a python (any `python[N.N]`), node, bun, deno, ruby or perl script, inline (`-c`, `-e`, `-E`, `-p`, `--eval`, `--print`, in a flag cluster too, or `deno eval`) or a heredoc or pipe on stdin when the interpreter names no script file (`bun run -` and `deno run -` too), whose text writes a file: `open(p, 'w'|'a'|'x'|'r+'…)` as the second argument or `mode=`, perl's `open($fh, '>' …)`, `write_text`/`write_bytes`, `fileinput … inplace=True`, `writeFile[Sync]`/`appendFile[Sync]`/`createWriteStream`, `Bun.write`, `Deno.writeFile`/`writeTextFile`, `File.write`/`IO.write`/`binwrite`.

A first loosening on 2026-12-29, before the rule was removed: a write passed when every target is a literal path under `/tmp`, `/private/tmp` or `$TMPDIR` with no `..`: all the files an in-place editor names, or each quoted path a script opens (`open('/tmp/a','w')`, `Path('/tmp/a').write_text(`, `writeFileSync('/tmp/a'`). Scratch is no edit to review, and Claude 2.1 ran all of these shapes under bypassPermissions with no dialog. A path from a variable, `sys.argv` or a `cd` is still refused: the line does not say where it goes. Replayed over 14 days of worker commands, 120 of about 1,800 refusals now pass and nothing else changed.

The refusal names the Edit or Write tool and says the dialog would block the run. It is plain pattern matching on the normalized line (`src/policy/shell.ts`); no model.

Passes on purpose: scripts that only read (`open(p)`, `open(p, 'r', encoding=…)`, `readFileSync`, `File.read`, `perl -ne`), a script file on disk (`python3 script.py`), a heredoc fed to a script file or a module (`python3 -m json.tool <<EOF`), and a `>` inside the script. False negatives are accepted: the dialog still auto-blocks. A `sed -i` on a backlog.md still names tasks-axi (the tasks rule runs first).

A leader and a Pi worker are not held to it: neither has the Claude dialog to block on.

## No static backstop

`workerBashDenies` (`src/policy/static.ts`) carried `Bash(sed -i *)` and five like it until 2026-12-29. A settings prefix cannot tell a temp file from the repository's, so they would have refused what the rule now allows, as for rm-target (docs/notes/2026-12-21-a-worker-s-mv.md).

## Tests

- `test/unit/toolkit.test.ts` "rule: script-edit": the l90 command and each write shape denied, read-only scripts allowed, leader and Pi worker exempt, the exact reason.
- `test/unit/static-layers.test.ts`: no layer names the in-place editors.
- `test/integration/toolkit.test.ts`: one python heredoc write denied through the real `flowryn hook pre-tool`, and a read-only heredoc let through.
