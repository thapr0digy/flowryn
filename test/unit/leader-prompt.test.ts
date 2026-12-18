import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { rawCommands } from "../../src/policy/shell.ts";
import { bashRuleMatches, leaderAllow, sedScriptReadOnly, toolkitVerdict, type LeaderFacts, type ToolCall, type ToolkitPaths, type UserAllows } from "../../src/policy/toolkit.ts";

/**
 * The leader-prompt rule (docs/notes/2026-12-09-a-leader-s-cp.md): a Claude leader's known-safe
 * Bash call is answered allow by its hook, and a read-only line that cds outside the known folders
 * is denied with its fix. Pure: the real paths come from a fake file system.
 */

const HOME = "/Users/u";
const FLOWRYN_HOME = `${HOME}/.flowryn`;
const SIGNAL = `${HOME}/projects/appsec-signal`;
const FLOWRYN_REPO = `${HOME}/flowryn`;
const OUTSIDE = `${HOME}/elsewhere`;
const PAGE = `${FLOWRYN_HOME}/data/a-task/design/design.html`;

const PATHS: ToolkitPaths = {
  home: HOME,
  flowrynBacklog: `${FLOWRYN_HOME}/data/backlog.md`,
  flowrynTodos: `${FLOWRYN_HOME}/data/todos.md`,
  flowrynDb: `${FLOWRYN_HOME}/state/flowryn.db`,
};

const EXISTING = new Set([
  FLOWRYN_HOME,
  `${FLOWRYN_HOME}/data`,
  `${FLOWRYN_HOME}/data/backlog.md`,
  `${FLOWRYN_HOME}/state/flowryn.db`,
  PAGE,
  SIGNAL,
  `${SIGNAL}/src`,
  `${SIGNAL}/README.md`,
  FLOWRYN_REPO,
  `${FLOWRYN_REPO}/src`,
  OUTSIDE,
  `${OUTSIDE}/sub`,
  `${OUTSIDE}/notes.txt`,
  "/etc",
  "/etc/passwd",
]);
/** `${SIGNAL}/escape` is a symlink to /etc. */
const SYMLINKS: Record<string, string> = { [`${SIGNAL}/escape`]: "/etc" };

function fakeRealpath(path: string): string | null {
  let p = resolve(path);
  for (const [link, target] of Object.entries(SYMLINKS)) {
    if (p === link || p.startsWith(`${link}/`)) p = target + p.slice(link.length);
  }
  return EXISTING.has(p) ? p : null;
}

const NO_ALLOWS: UserAllows = { bashRules: [], directories: [] };

function facts(userAllows: UserAllows | null = NO_ALLOWS): LeaderFacts {
  return { roots: [FLOWRYN_HOME, SIGNAL, FLOWRYN_REPO], realpath: fakeRealpath, userAllows };
}

function leaderCall(command: string, over: Partial<ToolCall> = {}): ToolCall {
  return { harness: "claude", role: "leader", toolName: "Bash", toolInput: { command }, cwd: FLOWRYN_REPO, ...over };
}

function allows(command: string, over: Partial<ToolCall> = {}): boolean {
  const call = leaderCall(command, over);
  return toolkitVerdict(call, PATHS, { leader: facts() }) === null && leaderAllow(call, PATHS, facts()) !== null;
}

function denyRule(command: string, userAllows: UserAllows | null = NO_ALLOWS, over: Partial<ToolCall> = {}): string | null {
  return toolkitVerdict(leaderCall(command, over), PATHS, { leader: facts(userAllows) })?.rule ?? null;
}

describe("leader-prompt: the 2026-12-09 shapes", () => {
  test("a fetch and fast-forward in a registered checkout is allowed", () => {
    expect(allows("cd ~/projects/appsec-signal && git fetch && git merge --ff-only origin/main")).toBe(true);
  });

  test("tasks-axi's queue read in Flowryn's data folder is allowed", () => {
    expect(allows("cd ~/.flowryn/data && tasks-axi list --state queued")).toBe(true);
  });

  test("a read-only sed pipeline over a review page is allowed", () => {
    expect(allows(`sed -e 's/<[^>]*>//g' ${PAGE} | tr -s ' ' | head -50`)).toBe(true);
    expect(allows(`sed -e 's/<[^>]*>//g' < ${PAGE} | tr -s ' \\n' | head`)).toBe(true);
  });

  test("the allow names the rule", () => {
    const read = leaderAllow(leaderCall("cd ~/.flowryn/data && tasks-axi list"), PATHS, facts());
    expect(read?.reason).toContain("leader-prompt");
    // A known-safe read holds with the daemon down: it does not wait on the daemon's answer.
    expect(read?.needsDaemon).toBe(false);
  });
});

/**
 * The away gate pass (docs/notes/2026-11-23-phase-gates-pass-8f.md, task a-leader-s-qi): while the
 * user is away, the leader's one plain, reasoned `flowryn gate pass` is allowed, on the daemon's word
 * that the gate is the leader's to judge (needsDaemon). At the Mac, or in any other shape, it is not.
 */
const PASS = "flowryn gate pass landscape-rollup-threat-gb --gate-id g2342";

function away(on: boolean): LeaderFacts {
  return { ...facts(), userAway: () => on };
}

/** The hook's answer to a leader line: no deny rule, then leaderAllow. */
function allowance(command: string, on = true, over: Partial<ToolCall> = {}) {
  const call = leaderCall(command, over);
  return toolkitVerdict(call, PATHS, { leader: away(on) }) === null ? leaderAllow(call, PATHS, away(on)) : null;
}

describe("leader-prompt: the away gate pass", () => {
  test("2026-12-12's line, a reason inline, is allowed while away, on the daemon's answer", () => {
    const allowed = allowance(`${PASS} --rationale "Leader verdict (user away, unattended): approve as drawn; q374 as drawn."`);
    expect(allowed).toEqual({ reason: expect.stringContaining("leader-prompt"), needsDaemon: true });
  });

  test.each([
    ["a quoted heredoc reason", `${PASS} --rationale - <<'EOF'\nMatches the brief; second look done.\nEOF`],
    ["a here-string reason", `${PASS} --rationale - <<< 'matches the brief'`],
  ])("%s is allowed while away", (_name, command) => {
    expect(allowance(command)?.needsDaemon).toBe(true);
  });

  test("at the Mac (away off, or the flag unread) it is not allowed", () => {
    expect(allowance(`${PASS} --rationale 'ok'`, false)).toBeNull();
    const call = leaderCall(`${PASS} --rationale 'ok'`);
    expect(leaderAllow(call, PATHS, facts())).toBeNull();
  });

  test.each([
    ["no reason", PASS],
    ["an empty reason", `${PASS} --rationale ''`],
    ["a stdin reason with no stdin", `${PASS} --rationale -`],
    ["an empty heredoc", `${PASS} --rationale - <<'EOF'\nEOF`],
    ["no gate id", "flowryn gate pass a-task --rationale 'ok'"],
    ["a malformed gate id", "flowryn gate pass a-task --gate-id 2342 --rationale 'ok'"],
    ["a flag given twice", `${PASS} --gate-id g1 --rationale 'ok'`],
    ["a --flag=value form", "flowryn gate pass a-task --gate-id=g7 --rationale='matches the brief'"],
    ["--stage", `${PASS} --stage design --rationale 'ok'`],
    ["--json", `${PASS} --rationale 'ok' --json`],
    ["Pi's key file", `${PASS} --rationale 'ok' --key-file k`],
    ["an unknown flag", `${PASS} --rationale 'ok' --by captain`],
    ["a second positional", `${PASS} other --rationale 'ok'`],
    ["a global flag before the verb", `flowryn --json gate pass a-task --gate-id g1 --rationale 'ok'`],
    ["a leading cd", `cd ~/flowryn; ${PASS} --rationale 'ok'`],
    ["a chained command", `${PASS} --rationale 'ok' && rm -rf ~/x`],
    ["a second line", `${PASS} --rationale 'ok'\nrm -rf ~/x`],
    ["a pipe", `${PASS} --rationale 'ok' 2>&1 | tail -5`],
    ["a piped reason", `echo ok | ${PASS} --rationale -`],
    ["a redirect", `${PASS} --rationale 'ok' > /tmp/out`],
    ["a command substitution", `${PASS} --rationale "$(cat /etc/passwd)"`],
    ["a variable", `${PASS} --rationale "$REASON"`],
    ["an unquoted heredoc that expands", `${PASS} --rationale - <<EOF\n$(touch /tmp/pwned)\nEOF`],
    ["a background job", `${PASS} --rationale 'ok' &`],
    ["the binary by path", `$FLOWRYN_BIN gate pass a-task --gate-id g1 --rationale 'ok'`],
    ["a quoted task that is not a task id", `flowryn gate pass 'a task' --gate-id g1 --rationale 'ok'`],
  ])("%s: not allowed", (_name, command) => {
    expect(allowance(command)).toBeNull();
  });

  test("a worker, a Pi leader or another tool gets no allow", () => {
    const line = `${PASS} --rationale 'ok'`;
    expect(allowance(line, true, { role: "worker" })).toBeNull();
    expect(leaderAllow(leaderCall(line, { harness: "pi" }), PATHS, away(true))).toBeNull();
    expect(leaderAllow(leaderCall(line, { toolName: "Monitor" }), PATHS, away(true))).toBeNull();
  });

  test.each(["flowryn merge a-task", "flowryn approve a-task --gate design", "flowryn hook pre-tool", "flowryn cleanup a-task", "flowryn leader repin", "flowryn decide q1 yes --by captain"])("%s stays unsafe while away", (command) => {
    expect(allowance(command)).toBeNull();
    expect(allowance(`${command} --rationale 'ok'`)).toBeNull();
  });
});

describe("leader-prompt: allowed shapes", () => {
  test.each([
    ["a flowryn verb", "flowryn fleet"],
    ["flowryn verbs chained", "flowryn show a-task && flowryn brief"],
    ["git -C on a checkout", `git -C ${SIGNAL} log --oneline -5`],
    ["git with no pager", "git --no-pager diff --stat"],
    ["a fast-forward pull", `cd ${SIGNAL} && git pull --ff-only`],
    ["a fetch with prune", `git -C ${SIGNAL} fetch --prune origin`],
    ["a branch listing", `git -C ${SIGNAL} branch -a --contains HEAD`],
    ["a tag listing", `git -C ${SIGNAL} tag --list 'v0.5*' --sort=-v:refname`],
    ["a remote listing", `git -C ${SIGNAL} remote -v`],
    ["gh-axi read", "gh-axi pr view 42"],
    ["gh-axi checks", "gh-axi pr checks 42 --repo slidehq/signal"],
    ["gh-axi bare", "gh-axi"],
    ["sqlite-axi query", `sqlite-axi query --db ${FLOWRYN_HOME}/state/flowryn.db "select id from projects"`],
    ["jira-axi read", "jira-axi workitem view SEC-1"],
    ["docker stats", "docker stats --no-stream"],
    ["docker ps", "docker ps -a"],
    ["sysctl read", "sysctl vm.swapusage"],
    ["ps into head", "ps aux | head -20"],
    ["df", "df -h"],
    ["memory_pressure quiet", "memory_pressure -Q"],
    ["memory_pressure bare", "memory_pressure"],
    ["rg in the cwd, errors dropped", "rg -n foo src 2>/dev/null"],
    ["grep recursive in a checkout", `grep -rn TODO ${SIGNAL}/src`],
    ["jq over a file", `jq '.x' ${SIGNAL}/README.md`],
    ["cat, wc", `cat ${SIGNAL}/README.md | wc -l`],
    ["sort and uniq on a pipe", "ps aux | sort -k3 -n | uniq -c | tail -n 5"],
    ["cut on a pipe", "df -h | cut -d ' ' -f 1"],
    ["ls a checkout", `ls -la ${SIGNAL}`],
    ["find by name in a checkout", `find ${SIGNAL}/src -name '*.ts' -type f -not -path '*/node_modules/*'`],
    ["find with a grouped or", `find ${SIGNAL} -maxdepth 2 \\( -name a -o -name b \\) -print`],
    ["find in the cwd", "find . -name x"],
    ["fd with a pattern and a folder", `fd -e ts handler ${SIGNAL}/src`],
    ["fd in the cwd", "fd -H config"],
    ["file on a checkout's files", `file ${SIGNAL}/README.md ${SIGNAL}/src`],
    ["file --mime-type", `file --mime-type -b ${SIGNAL}/README.md`],
    ["stat a file", `stat ${SIGNAL}/README.md`],
    ["stat with a BSD format", `stat -f '%z %Sm' ${SIGNAL}/README.md`],
    ["stat with a GNU format", `stat --format=%s ${SIGNAL}/README.md`],
    ["a $HOME path", "cat $HOME/projects/appsec-signal/README.md"],
    ["a single-quoted regex anchor", "rg 'foo$' src"],
    ["echo and pwd", "pwd; echo done"],
    ["a flowryn verb with --json", "flowryn --json fleet"],
    ["fd duplication with a space", "git status >& 2"],
    ["a sed bracket without the delimiter", `sed -n 's/[0-9]*//p' ${SIGNAL}/README.md`],
    ["a valued flag with its value attached", `head -n5 ${SIGNAL}/README.md`],
    ["a pattern flag ending a cluster", `rg -ie foo ${SIGNAL}/src`],
    ["jq --slurp, which jq matches exactly", `jq --slurp . ${SIGNAL}/README.md`],
    ["grep with long boolean flags", `grep --line-number --ignore-case foo ${SIGNAL}/README.md`],
    ["a quoted heredoc keeps its body literal", "cat <<'EOF'\n$(x)\nEOF"],
    ["a double-quoted heredoc delimiter", 'cat <<"EOF"\n`x` $Y\nEOF'],
    ["an escaped heredoc delimiter", "cat <<\\EOF\n$(x)\nEOF"],
    ["an unquoted heredoc with no expansion", "cat <<EOF\nplain text\nEOF"],
  ])("%s", (_name, command) => {
    expect(allows(command)).toBe(true);
  });
});

describe("leader-prompt: never allowed", () => {
  test.each([
    ["a redirect to a file", "echo x > notes.txt"],
    ["an append to a file", "git log >> log.txt"],
    ["tee", "git log | tee log.txt"],
    ["sed in place", `sed -i 's/a/b/' ${SIGNAL}/README.md`],
    ["sed in place in a cluster", `sed -ni 's/a/b/' ${SIGNAL}/README.md`],
    ["sed's w command", `sed -n '/x/w out.txt' ${SIGNAL}/README.md`],
    ["sed's s///w flag", `sed 's/a/b/w out.txt' ${SIGNAL}/README.md`],
    ["sed's e command", `sed '1e date' ${SIGNAL}/README.md`],
    ["BSD sed's -I in place", `sed -I.bak 's/a/b/' ${SIGNAL}/README.md`],
    ["BSD sed's -I in a cluster", `sed -nIbak 's/a/b/' ${SIGNAL}/README.md`],
    ["sed's --in-place abbreviated", `sed --in=bak 's/a/b/' ${SIGNAL}/README.md`],
    ["a delimiter inside a sed bracket hides a w", `sed 's/[/]/x/;w /tmp/pwn' ${SIGNAL}/README.md`],
    ["sed -f with its file attached", `sed -f/tmp/w.sed -e p ${SIGNAL}/README.md`],
    ["sed's script ending a cluster", `sed -ne 'w /tmp/pwn' ${SIGNAL}/README.md`],
    ["sort -o with its file attached", `sort -o/Users/u/.zshrc ${SIGNAL}/README.md`],
    ["sort --output abbreviated", `sort --outp=/Users/u/.zshrc ${SIGNAL}/README.md`],
    ["sort --compress-program abbreviated", `sort --compress-prog=/tmp/x ${SIGNAL}/README.md`],
    ["rg --hostname-bin runs a program", "rg --hostname-bin=/tmp/x foo src"],
    ["an unknown flag's value outside the known folders", "ls --color=/etc/passwd"],
    ["a >& redirect to a file", "echo x >& ~/.bashrc"],
    ["a >& redirect to a file, no space", "ps >&/tmp/out"],
    ["a --json before cleanup", "flowryn --json cleanup a-task"],
    ["a --json before merge", "flowryn --json merge 42"],
    ["a --json inside gate pass", "flowryn gate --json pass a-task"],
    ["a quoted merge verb", `flowryn "merge" 42`],
    ["sort -T writes its temporary files into a folder", `sort -T ${SIGNAL} ${SIGNAL}/README.md`],
    ["find -delete", `find ${SIGNAL} -name x -delete`],
    ["find -exec", `find ${SIGNAL} -name x -exec rm {} +`],
    ["find -execdir", `find ${SIGNAL} -execdir sh -c x ;`],
    ["find -fprint writes a file", `find ${SIGNAL} -fprint /tmp/out`],
    ["find -ok", `find ${SIGNAL} -ok rm {} ;`],
    ["find with an unknown primary", `find ${SIGNAL} -fls /tmp/out`],
    ["find -newer outside the known folders", `find ${SIGNAL} -newer /etc/passwd`],
    ["find from outside the known folders", "find /etc -name passwd"],
    ["fd -x runs a program", `fd x ${SIGNAL} -x rm`],
    ["fd --exec-batch", `fd x ${SIGNAL} --exec-batch rm`],
    ["fd --base-directory elsewhere", `fd --base-directory /etc passwd`],
    ["fd --search-path elsewhere", `fd --search-path /etc passwd`],
    ["fd with no pattern", `fd`],
    ["file -C writes a magic file", `file -C -m ${SIGNAL}/README.md`],
    ["file --compile abbreviated", `file --compi -m ${SIGNAL}/README.md`],
    ["file -m reads a magic file it does not name as an operand", `file -m /etc/passwd ${SIGNAL}/README.md`],
    ["file -m in a cluster", `file -bm/etc/passwd ${SIGNAL}/README.md`],
    ["file -f reads a list of names", `file -f /etc/passwd`],
    ["file -p sets file times", `file -p ${SIGNAL}/README.md`],
    ["file -z may run a decompressor", `file -z ${SIGNAL}/README.md`],
    ["file outside the known folders", "file /etc/passwd"],
    ["stat outside the known folders", "stat /etc/passwd"],
    ["an unknown stat long flag may take the next word", `stat --cached never ${SIGNAL}/README.md`],
    ["sort -o", `sort -o ${SIGNAL}/README.md ${SIGNAL}/README.md`],
    ["sort -o in a cluster", `sort -uo ${SIGNAL}/README.md ${SIGNAL}/README.md`],
    ["uniq with an output file", `uniq ${SIGNAL}/README.md ${SIGNAL}/src`],
    ["rg --pre runs a program", "rg --pre ./x foo src"],
    ["grep --exclude-from reads a file it does not name as an operand", `grep --exclude-from /etc/x foo ${SIGNAL}/README.md`],
    ["grep --group-separator takes its value only after =", "grep --group-separator x /etc/passwd"],
    ["an unknown grep long flag may take the next word as a file", `grep --include-from /etc/x foo ${SIGNAL}/README.md`],
    ["git push", `git -C ${SIGNAL} push`],
    ["a merge that is not fast-forward only", `git -C ${SIGNAL} merge origin/main`],
    ["a forced fetch refspec", `git -C ${SIGNAL} fetch origin +main:main`],
    ["a fetch into a local branch", `git -C ${SIGNAL} fetch origin main:main`],
    ["a new branch", `git -C ${SIGNAL} branch new-work`],
    ["a branch delete", `git -C ${SIGNAL} branch -D old`],
    ["a new tag", `git -C ${SIGNAL} tag v1.0.0`],
    ["git -c config", `git -C ${SIGNAL} -c core.pager=x log`],
    ["git diff --no-index", `git -C ${SIGNAL} diff --no-index /etc/passwd README.md`],
    ["git log --output", `git -C ${SIGNAL} log --output=x`],
    ["ls-remote --upload-pack abbreviated", `git -C ${SIGNAL} ls-remote --upload='sh -c x' .`],
    ["ls-remote --exec abbreviated", `git -C ${SIGNAL} ls-remote --ex=x .`],
    ["sed's w after a label, as GNU sed reads it", `sed -n ':a;w /tmp/out' ${SIGNAL}/README.md`],
    ["git checkout", `git -C ${SIGNAL} checkout main`],
    ["a pipe into a shell", "echo ls | bash"],
    ["xargs", "ls | xargs rm"],
    ["command substitution", "echo $(git log -1)"],
    ["a command substitution in a heredoc body", "cat <<EOF\n$(touch x)\nEOF"],
    ["backticks in a heredoc body", "jq . <<EOF\n`touch x`\nEOF"],
    ["arithmetic in a heredoc body", "cat <<EOF\n$((1+1))\nEOF"],
    ["a variable in a heredoc body", "cat <<-EOF\n\t$X\n\tEOF"],
    ["backticks", "echo `git log -1`"],
    ["a variable word", "cat $FILE"],
    ["a double-quoted variable", 'git log "$REF"'],
    ["a glob", "cat *.md"],
    // A scoped leader's plain read on read-only code may take one; the known-safe check never does.
    ["a glob under a known folder", `rg x ${SIGNAL}/src/*.ts`],
    ["a glob after cd into a known folder", `cd ${SIGNAL} && cat src/*.ts`],
    ["a background job", "git status &"],
    ["a subshell", "(git status)"],
    ["sudo", "sudo head /etc/passwd"],
    ["an assignment", "GIT_DIR=/tmp git log"],
    ["a path-named binary", "./dist/flowryn fleet"],
    ["a merge verb", "flowryn merge a-task"],
    ["a cleanup", "flowryn cleanup a-task --discard"],
    ["a captain answer", "flowryn decide q1 --answer a --by captain"],
    ["a gate pass", "flowryn gate pass a-task"],
    ["memory_pressure that allocates", "memory_pressure -l warn"],
    ["sysctl write", "sysctl -w kern.x=1"],
    ["docker run", "docker run alpine"],
    ["gh-axi write", "gh-axi pr merge 42"],
    ["gh-axi api", "gh-axi api repos/x"],
    ["sqlite-axi update", "sqlite-axi update"],
    ["a tasks-axi write", "cd ~/.flowryn/data && tasks-axi done a-task"],
    ["a read outside the known folders", "cat /etc/passwd"],
    ["a read escaping by ..", `cat ${SIGNAL}/../../../../etc/passwd`],
    ["a read escaping by a symlink", `cat ${SIGNAL}/escape/passwd`],
    ["git in a symlinked folder", `git -C ${SIGNAL}/escape log`],
    ["a cd into an unknown folder", `cd ${OUTSIDE} && cat notes.txt`],
    ["a cd through a symlink", `cd ${SIGNAL}/escape && cat passwd`],
    ["a second cd", `cd ${SIGNAL} && cd ${OUTSIDE} && ls`],
    ["a missing file", `cat ${SIGNAL}/nope.txt`],
    ["an unknown command", "make test"],
    ["a cd alone", `cd ${SIGNAL}`],
  ])("%s", (_name, command) => {
    expect(allows(command)).toBe(false);
  });

  test("rg with no path in a cwd outside the known folders", () => {
    expect(allows("rg foo", { cwd: OUTSIDE })).toBe(false);
  });

  test("never for a worker, a Pi leader, or another tool", () => {
    const command = `git -C ${SIGNAL} log -1`;
    expect(leaderAllow(leaderCall(command, { role: "worker" }), PATHS, facts())).toBeNull();
    expect(leaderAllow(leaderCall(command, { harness: "pi" }), PATHS, facts())).toBeNull();
    expect(leaderAllow(leaderCall(command, { toolName: "Read" }), PATHS, facts())).toBeNull();
  });
});

describe("leader-prompt: the deny and its fix", () => {
  test("a read-only line that cds outside the known folders is denied, naming git -C", () => {
    const verdict = toolkitVerdict(leaderCall(`cd ${OUTSIDE} && git log -1`), PATHS, { leader: facts() });
    expect(verdict?.rule).toBe("leader-prompt");
    expect(verdict?.reason).toContain("git -C");
    expect(denyRule(`cd ${OUTSIDE} && cat notes.txt | head`)).toBe("leader-prompt");
  });

  test("no deny when the user's settings allow it", () => {
    expect(denyRule(`cd ${OUTSIDE} && git log -1`, { bashRules: [], directories: [OUTSIDE] })).toBeNull();
    expect(denyRule(`cd ${OUTSIDE} && git log -1`, { bashRules: ["cd:*", "git log:*"], directories: [] })).toBeNull();
    expect(denyRule(`cd ${OUTSIDE} && git log -1`, { bashRules: ["*"], directories: [] })).toBeNull();
  });

  test("no deny when the user's settings cannot be read", () => {
    expect(denyRule(`cd ${OUTSIDE} && git log -1`, null)).toBeNull();
  });

  test("no deny when the rest of the line has no safe form, or the folder is under the session's cwd", () => {
    expect(denyRule(`cd ${OUTSIDE} && make`)).toBeNull();
    expect(denyRule(`cd ${OUTSIDE} && echo x > out.txt`)).toBeNull();
    expect(denyRule(`cd ${OUTSIDE}/sub && ls`, NO_ALLOWS, { cwd: OUTSIDE })).toBeNull();
  });

  test("no deny for a known folder, a worker, or without the leader's facts", () => {
    expect(denyRule(`cd ${SIGNAL} && git log -1`)).toBeNull();
    expect(denyRule(`cd ${OUTSIDE} && git log -1`, NO_ALLOWS, { role: "worker" })).toBeNull();
    expect(toolkitVerdict(leaderCall(`cd ${OUTSIDE} && git log -1`), PATHS)).toBeNull();
  });
});

describe("bashRuleMatches: the user's allow rules", () => {
  test.each([
    ["git log:*", "git log -1", true],
    ["git log:*", "git log", true],
    ["git log:*", "git logx", false],
    ["git log *", "git log -1", true],
    ["git log *", "git logx", false],
    ["npm run *:check", "npm run lint:check", true],
    ["ls", "ls", true],
    ["ls", "ls -la", false],
    ["*", "anything at all", true],
  ])("%s against %s", (rule, text, expected) => {
    expect(bashRuleMatches(rule, text)).toBe(expected);
  });
});

describe("sedScriptReadOnly", () => {
  test.each([
    ["s/<[^>]*>//g", true],
    ["s|a|b|g", true],
    ["/x/d", true],
    ["1,10p", true],
    ["$!N;P;D", true],
    ["/start/,/end/{s/a/b/;p}", true],
    ["s/a/b/w out", false],
    ["s/a/b/e", false],
    ["/x/w out", false],
    ["1e date", false],
    ["r /etc/passwd", false],
    ["s/a/b", false],
    ["s/[0-9]/x/g", true],
    ["s/[[:alpha:]]/x/", true],
    ["/[]a]/p", true],
    ["s/[/]/x/;w /tmp/pwn", false],
    ["/[/]/w /tmp/pwn", false],
    ["s/a/[/]/", false],
    [":a;w /tmp/out", false],
    [":a w /tmp/out", false],
    ["b a w /tmp/out", false],
    ["t a w /tmp/out", false],
    [":a", false],
    [":a;N;ba", false],
  ])("%s", (script, expected) => {
    expect(sedScriptReadOnly(script)).toBe(expected);
  });
});

describe("shell reader: what leader-prompt needs", () => {
  test("operators lists every control operator", () => {
    expect(rawCommands("a && b || c; d | e & f").operators).toEqual(["&&", "||", ";", "|", "&"]);
    expect(rawCommands("(a)").operators).toEqual(["(", ")"]);
  });

  test(">& to a word that is not an fd writes that file; 2>&1 and >&- do not", () => {
    expect(rawCommands("echo hi >& ~/.zshrc").raw[0]!.redirects).toEqual([{ op: "&>", target: "~/.zshrc" }]);
    expect(rawCommands("ps >&/tmp/out").raw[0]!.redirects).toEqual([{ op: "&>", target: "/tmp/out" }]);
    expect(rawCommands("git log 2>&1 >&- | head").raw[0]!.redirects).toEqual([]);
    expect(rawCommands("git log >& 2").raw[0]!.words).toEqual(["git", "log"]);
  });

  test("expanding marks words the shell would change, not single-quoted dollars", () => {
    const [cmd] = rawCommands(`grep 'a$' "$X" $Y \${Z} "plain" 'b' \\$lit`).raw;
    expect(cmd!.expanding).toEqual(["$X", "$Y", "${Z}"]);
    expect(rawCommands("cat > $OUT").raw[0]!.expanding).toEqual(["$OUT"]);
    expect(rawCommands('cat <<< "$X"').raw[0]!.expanding).toEqual([]);
  });

  test("an unquoted heredoc's substitutions are read as commands; a quoted one's are not", () => {
    expect(rawCommands("cat <<EOF\na $(touch x) `rm y`\nEOF").nested).toEqual(["touch x", "rm y"]);
    expect(rawCommands("cat <<'EOF'\na $(touch x)\nEOF").nested).toEqual([]);
    expect(rawCommands("cat <<EOF\na \\$(touch x)\nEOF").nested).toEqual([]);
  });
});
