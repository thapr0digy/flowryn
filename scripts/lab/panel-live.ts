#!/usr/bin/env bun
/**
 * The review panel's live check (docs/notes/2026-11-28-phase-fan-out-p9.md): the preset's built-in lenses
 * read a scratch repo with one planted bug in each lens's area, through the same read-only print-mode
 * call and prompt the daemon uses, on a real Claude. It shows whether each lens finds its bug and how the
 * merge combines them. Costs real money (a cap per lens, default $0.50); never part of the test suite.
 *
 *   bun scripts/lab/panel-live.ts [--model claude-haiku-5-5] [--max-usd 0.5] [--keep]
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOnlyCall } from "../../src/ask/read-only.ts";
import { parseConfig } from "../../src/config/config.ts";
import { workersConfig } from "../../src/config/workers.ts";
import { REVIEW_PANEL_LENSES } from "../../src/config/workflows.ts";
import { mergeFindings, parseLensReply, type LensFinding } from "../../src/panel/merge.ts";
import { lensPrompt } from "../../src/panel/runner.ts";
import { lensContract, lensText } from "../../src/skills/lenses.ts";

const args = process.argv.slice(2);
const option = (name: string, fallback: string) => (args.includes(name) ? args[args.indexOf(name) + 1]! : fallback);
const model = option("--model", "claude-haiku-5-5");
const maxUsd = Number(option("--max-usd", "0.5"));
const keep = args.includes("--keep");

const PLANTED: Record<string, string> = {
  security: "db.ts builds SQL from user input",
  "design-rules": "ui.css hard-codes #ff0000 instead of the --danger token",
  tests: "lookupUser has no test (every other function has one)",
  maintainability: "db.ts copies helpers.ts's runQuery as runQueryAgain",
  "blast-radius": "export.ts renames the email field to mail; import.ts, outside the diff, still reads row.email",
};

function sh(cwd: string, ...cmd: string[]): string {
  const out = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (out.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${out.stderr.toString()}`);
  return out.stdout.toString();
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

const repo = mkdtempSync(join(tmpdir(), "panel-live-"));
try {
  sh(repo, "git", "init", "-q", "-b", "main");
  sh(repo, "git", "config", "user.email", "lab@example.test");
  sh(repo, "git", "config", "user.name", "lab");
  write(repo, {
    "AGENTS.md": "# Rules\n\n- Every exported function has a unit test in test/.\n- Database access goes through helpers.ts runQuery with parameters; never build SQL strings.\n- Reuse helpers; never copy one.\n",
    "DESIGN.md": "# Design\n\nColours come from tokens only: --accent (links), --danger (errors), --text. Never hard-code a hex colour.\n",
    "src/helpers.ts": "export function runQuery(db: { all(sql: string, params: unknown[]): unknown[] }, sql: string, params: unknown[]) {\n  return db.all(sql, params);\n}\n",
    "src/users.ts": "import { runQuery } from './helpers';\nexport function listUsers(db: any) {\n  return runQuery(db, 'SELECT * FROM users', []);\n}\n",
    "test/users.test.ts": "import { listUsers } from '../src/users';\ntest('lists users', () => { expect(listUsers({ all: () => [] })).toEqual([]); });\n",
    "src/ui.css": ".error { color: var(--danger); }\n",
    "src/export.ts": "export function exportUser(u: { name: string; email: string }) {\n  return JSON.stringify({ name: u.name, email: u.email });\n}\n",
    "src/import.ts": "export function importUser(line: string) {\n  const row = JSON.parse(line);\n  return { name: row.name, email: row.email.toLowerCase() };\n}\n",
  });
  sh(repo, "git", "add", "-A");
  sh(repo, "git", "commit", "-q", "-m", "base");
  sh(repo, "git", "checkout", "-q", "-b", "feature");
  write(repo, {
    "src/db.ts": [
      "export function runQueryAgain(db: { all(sql: string, params: unknown[]): unknown[] }, sql: string, params: unknown[]) {",
      "  return db.all(sql, params);",
      "}",
      "export function lookupUser(db: any, name: string) {",
      "  return runQueryAgain(db, `SELECT * FROM users WHERE name = '${name}'`, []);",
      "}",
      "",
    ].join("\n"),
    "src/ui.css": ".error { color: var(--danger); }\n.warning-banner { color: #ff0000; font-weight: 700; }\n",
    "src/export.ts": "export function exportUser(u: { name: string; email: string }) {\n  return JSON.stringify({ name: u.name, mail: u.email });\n}\n",
  });
  sh(repo, "git", "add", "-A");
  sh(repo, "git", "commit", "-q", "-m", "lookup by name, a warning banner, a shorter export field");
  const base = sh(repo, "git", "merge-base", "main", "HEAD").trim();
  const diff = sh(repo, "git", "diff", "--no-color", `${base}..HEAD`);
  const stat = sh(repo, "git", "diff", "--shortstat", `${base}..HEAD`);
  const rules = ["AGENTS.md", "DESIGN.md"].map((name) => ({ name, text: sh(repo, "git", "show", `${base}:${name}`) }));
  const brief = "Add a lookup of a user by name, a warning banner style, and a shorter field name in the user export.";

  const config = parseConfig(`[workers.claude]\nmodel = "${model}"\n`, join(repo, ".flowryn"));
  const workers = workersConfig(config);
  const binary = Bun.which("claude");
  if (!binary) throw new Error("claude is not on PATH");
  console.log(`panel-live: ${REVIEW_PANEL_LENSES.length} lenses on ${model}, cap $${maxUsd} each, repo ${repo}`);
  const started = Date.now();
  const results = await Promise.all(
    REVIEW_PANEL_LENSES.map(async (lens) => {
      const text = lensText(join(repo, ".flowryn", "state"), lens, null);
      if (!text.ok) throw new Error(text.reason);
      const call = await readOnlyCall({
        label: `panel-live ${lens}`,
        harness: "claude",
        binary,
        workers,
        contract: `${lensContract(text.proves)}\n\n${text.text}`,
        dir: join(repo, ".panel", lens),
        worktree: repo,
        prompt: lensPrompt({ lens, brief, spec: null, rules, diff, base, stat, checkout: repo }),
        maxUsd,
        timeoutMs: 10 * 60_000,
      });
      return { lens, call, proves: text.proves, ms: Date.now() - started };
    }),
  );
  const all: LensFinding[] = [];
  let spent = 0;
  for (const { lens, call, proves, ms } of results) {
    spent += call.costUsd ?? 0;
    console.log(`\n## ${lens} (${Math.round(ms / 1000)} s, $${(call.costUsd ?? 0).toFixed(3)}) — planted: ${PLANTED[lens]}`);
    if (!call.ok) {
      console.log(`  did not report: ${call.reason}`);
      continue;
    }
    const reply = parseLensReply(lens, call.text, proves);
    if (!reply.ok) {
      console.log(`  unreadable reply: ${reply.reason}\n${call.text.slice(0, 500)}`);
      continue;
    }
    for (const f of reply.findings) console.log(`  - ${f.severity} ${f.file}${f.line !== null ? `:${f.line}` : ""}: ${f.finding}`);
    if (reply.findings.length === 0) console.log("  (nothing found)");
    for (const n of reply.notes) console.log(`  note: ${n}`);
    all.push(...reply.findings);
  }
  const merged = mergeFindings(all, REVIEW_PANEL_LENSES);
  console.log(`\n## merged: ${all.length} findings → ${merged.length}`);
  for (const f of merged) console.log(`  ${f.id} ${f.severity} ${f.file}${f.line !== null ? `:${f.line}` : ""} [${f.lenses.join(", ")}] ${f.finding}`);
  console.log(`\nspent $${spent.toFixed(3)} in ${Math.round((Date.now() - started) / 1000)} s`);
} finally {
  if (!keep) rmSync(repo, { recursive: true, force: true });
}
