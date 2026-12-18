# A leader's known-safe shell calls never wait on a prompt (leader-prompt)

- Status: done
- Open: not yet run live: that a PreToolUse allow skips Claude's own prompt (a cd outside its working folders with git, a quoted `>` read as a redirect) on the installed Claude version is from Claude Code's documentation; a live spike is a follow-up

While the user is away, the leader's loop used to stall on a Claude permission prompt until they came back (30 min on 2026-12-03; again 2026-12-09). The toolkit rule `leader-prompt` (src/policy/toolkit.ts) has the Claude leader's PreToolUse hook answer its known-safe Bash calls itself. No model: the decision reads the parsed line (src/policy/shell.ts), real paths and the user's Claude permission lists.

## What it decides

For a Claude leader's Bash call (a `fwl_` token, harness claude), after every other toolkit rule has passed:

1. **Allow** (`leaderAllow`) when the whole line is a known-safe shape. The hook prints `permissionDecision: "allow"` with the reason `Flowryn (leader-prompt): a known-safe call (...)`. The daemon's own answer comes first: a `permission` from `hook.pre-tool` (a merge, gate or captain ask, a ScheduleWakeup deny) wins. A static ask or deny rule in the settings still beats any hook allow (M0 c15), so the discard and allow-red asks hold. With the daemon down the allow still prints.
2. **Deny** (rule `leader-prompt`, recorded as `toolkit.denied`) when the line starts `cd <dir>`, `<dir>` is outside every known folder and outside the session's cwd, the rest would be allowed in `<dir>`, and the user's own Claude settings do not allow it. The reason names the rewrite: `git -C <dir>`, the absolute path for a read, `tasks-axi --file`, or registering the folder as a project.
3. **Anything else**: no output, as before. Workers, Pi leaders and every other tool are untouched. Both answers apply whether or not the user is away.

### Known folders

The real paths of every registered project's checkout (`listProjects`, flowryn.db opened read-only) and Flowryn's home (data, state, report folders, the worktree pool). Every path the rule checks is resolved (`~`, `$HOME/`, the effective cwd) and real-pathed first, so `..` and symlinks cannot leave a folder. A path that does not resolve is outside. Flowryn's home holds the leader's own state; it could already read that through the flowryn verbs.

### The line

- No command or process substitution, no backtick, and no `$` or backtick in a heredoc body unless its delimiter is quoted (`<<'EOF'`); operators only `&&`, `||`, `;`, `|`, newline (no `&`, no subshell).
- No assignment, no path-named binary (`./dist/flowryn`), no glob, no expansion but a leading `$HOME/` (a `$` in single quotes, a regex anchor, is fine).
- Redirects only fd duplication (`2>&1`, `>&-`), `<` from a file in a known folder, and output to `/dev/null`. `>&word` with a word that is not an fd writes that file, as `&>` does.
- Only the first command may be `cd <dir>`, into a known folder.
- No gated flowryn verb (merge, approve, hook, gate pass, leader repin, a captain decide: `LEADER_SHELL_GATE`) and no `flowryn cleanup`, read from the verb words with the CLI's anywhere flags (`--json`, `--help`, `-h`) taken out, so `flowryn --json cleanup` and `flowryn gate --json pass` are not allowed. The one exception, the leader's lone away gate pass, is in docs/notes/2026-11-23-phase-gates-pass-8f.md (task a-leader-s-qi).

### The commands

| Command | Allowed when |
|---|---|
| `flowryn` | any verb but the gated ones and `cleanup` |
| `git` | globals only `--no-pager` and one `-C <dir>`, its repository in a known folder; a read (`status`, `log`, `show`, `diff`, `rev-parse`, `rev-list`, `describe`, `ls-files`, `ls-tree`, `ls-remote`, `merge-base`, `cat-file`, `blame`, `shortlog`), a listing `branch`/`tag`/`remote`, `fetch` with no forced or renaming refspec, `merge --ff-only <ref>`, `pull --ff-only`. Never `--output`, `--no-index`, `--git-dir`, `--work-tree`, `--exec-path`, `--upload-pack`, `--ext-diff`, nor a prefix git takes for one (`ls-remote --uploa=x`) |
| `tasks-axi` | a read verb, its backlog (`--file`, `TASKS_AXI_FILE`, else `backlog.md` in the cwd) in a known folder |
| `gh-axi`, `jira-axi` | bare, help, or `<group> view\|list\|status\|checks\|diff` (gh-axi) / `view\|list\|search\|get` (jira-axi) |
| `sqlite-axi` | bare, help, `tables`, `schema`, `sample`, `query`, on a database in a known folder |
| `docker` | `stats`, `ps` |
| `sysctl` | no `-w`, no `name=value` |
| `ps`, `df`, `echo`, `pwd`, `tr` | always |
| `memory_pressure` | bare or `-Q` |
| `rg`, `grep`, `sed`, `jq`, `head`, `tail`, `wc`, `cat`, `cut`, `sort`, `uniq`, `ls`, `find`, `fd`, `file`, `stat` | every file read or folder searched in a known folder (the cwd when they read it by default); never `rg --pre`/`--hostname-bin`/`-z`/`-f`, `grep -f`, `sed -i`/`-I`/`-f` or a sed `w`, `W`, `e`, `r`, `R` command, `s///w`/`e` flag, `:` label or `b`/`t`/`T` branch (BSD and GNU sed end a label at different places), `jq -f`/`--rawfile`/`--slurpfile`/`-L`, `sort -o`/`-T`, a second `uniq` operand, a `find` primary outside its test-and-print list (`-exec`, `-execdir`, `-ok`, `-delete`, `-fprint*`, ...), or `fd -x`/`-X`/`--ignore-file`/`-C`/`--base-directory`/`--search-path`, or `file -C`/`-m`/`-M`/`-f`/`-p`/`-z`/`-Z` |

A flag value the rule does not know counts as a file, so an unknown shape falls to Claude, never to allow. For `grep` and `rg`, a long flag the spec does not know, written without `=`, falls to Claude too: it may take the next word (ugrep's `--include-from`), and `--color`/`--group-separator` take a value only after `=`. A short-flag cluster is read letter by letter as getopt does: a refused letter anywhere before the first value-taking letter refuses it (`sort -o/path`, `sed -nf/x`), and that letter takes the rest of the cluster or the next word as its value. For `sort`, `grep` and `sed`, whose getopt_long takes a unique prefix, a long flag that is a prefix of a refused one is refused (`sort --outp=x`); jq and rg match long flags exactly, so `jq --slurp` stays allowed. A sed regex whose bracket expression holds the delimiter (`s/[/]/x/`) is refused: BSD sed reads the bracket whole, GNU sed does not.

### The user's own allows

The deny never overrides the user. The hook reads `permissions.allow` (`Bash(...)` rules) and `permissions.additionalDirectories` from `$CLAUDE_CONFIG_DIR/settings.json` (else `~/.claude/settings.json`), the leader's settings file, and the session cwd's `.claude/settings.json` and `.claude/settings.local.json`. A cd target inside an additional directory, or a line whose every command matches an allow rule (`x:*` and `x *` as a prefix, another `*` as a wildcard), is not denied. A settings file that exists but does not parse means "cannot tell": no deny.

## Laws

`flowryn laws flowryn` lists the row in AGENTS.md: enforced by `hook: leader-prompt` and `test/unit/leader-prompt.test.ts`. The rule has no static Claude layer (src/policy/static.ts): an allow needs real paths, which Claude's settings cannot check.

## Tests

- `test/unit/leader-prompt.test.ts`: the three 2026-12-09 shapes allowed; one allowed case per command; writes, pushes, non-fast-forward merges, forced refspecs, pipes into a shell, substitutions, expansions, globs, `&`, wrappers, gated verbs, reads escaping by `..` or a symlink, and cds into unknown folders never allowed; never for a worker or a Pi leader; the deny and each case it steps aside (user allows, unreadable settings, unsafe rest, a folder under the cwd); `bashRuleMatches`; `sedScriptReadOnly`; the shell reader's `operators` and `expanding`.
- `test/integration/toolkit.test.ts`, "leader-prompt": through the real Claude leader hooks, a read in a registered checkout runs without a prompt and an unknown shape still asks; through the real pre-tool hook, the allow and the deny (with an empty Claude settings folder), and no allow for a worker token.
