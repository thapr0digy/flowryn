/**
 * Replay recorded worker commands through the hook's toolkit rules, before and after a change
 * (docs/notes/2026-12-29-flowryn-review-fixes.md). Synthetic cases prove what a rule's author thought
 * of; this shows what the change does to the commands workers really ran on this Mac. It runs as a
 * verify step when a change touches src/policy/** (src/verify/recommended.ts HOOK_POLICY_GLOB).
 *
 *   bun scripts/replay-hooks.ts                 compare the working tree with origin/main
 *   bun scripts/replay-hooks.ts --show <rule>   also print the commands whose verdict that rule changed
 *
 * Exit 1 when a rule's verdicts changed and no note this branch touches says so with a line
 * `Replay: <rule>, <rule>`: its author has looked at what changed. Commands are read as strings and
 * never run, and only counts are printed unless --show asks for more.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { toolkitVerdict, ToolkitPaths } from "../src/policy/toolkit.ts";
import { redactSecrets } from "../src/util/redact.ts";
import { NOTES_DIR } from "./docs/notes.ts";

const BASE = "origin/main";
const DAYS = 14;
/** Claude's transcript folders of Flowryn's workers, named after their worktrees. */
const WORKER_PROJECT = "-flowryn-data-worktrees-";

export interface Recorded {
  command: string;
  cwd: string;
}

type Verdict = typeof toolkitVerdict;

export interface RuleChange {
  refused: Recorded[];
  allowed: Recorded[];
}

/** The Bash commands one transcript's text records, each once. */
export function recordedCommands(transcript: string): Recorded[] {
  const out = new Map<string, Recorded>();
  for (const line of transcript.split("\n")) {
    if (!line.includes('"name":"Bash"')) continue;
    let entry: { cwd?: unknown; message?: { content?: unknown } };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      continue; // A live transcript's last line may be half written.
    }
    const cwd = typeof entry.cwd === "string" ? entry.cwd : "/";
    for (const block of Array.isArray(entry.message?.content) ? (entry.message.content as { name?: string; input?: { command?: unknown } }[]) : []) {
      const command = block.input?.command;
      if (block.name === "Bash" && typeof command === "string") out.set(command, { command, cwd });
    }
  }
  return [...out.values()];
}

/** What each rule newly refuses and newly allows; a command moved between rules counts for both. */
export function changedVerdicts(commands: readonly Recorded[], before: Verdict, after: Verdict, paths: ToolkitPaths): Map<string, RuleChange> {
  const changes = new Map<string, RuleChange>();
  const at = (rule: string) => {
    const change = changes.get(rule) ?? { refused: [], allowed: [] };
    changes.set(rule, change);
    return change;
  };
  for (const recorded of commands) {
    const call = { harness: "claude", role: "worker", toolName: "Bash", toolInput: { command: recorded.command }, cwd: recorded.cwd } as const;
    const was = before(call, paths)?.rule ?? null;
    const is = after(call, paths)?.rule ?? null;
    if (was === is) continue;
    if (was) at(was).allowed.push(recorded);
    if (is) at(is).refused.push(recorded);
  }
  return changes;
}

/** The rules a note says were replayed: its `Replay: <rule>, <rule>` lines. */
export function replayedRules(note: string): string[] {
  return [...note.matchAll(/^Replay: (.+)$/gm)].flatMap((m) => m[1]!.split(",").map((rule) => rule.trim()));
}

function git(args: string[], root: string): string {
  const done = Bun.spawnSync(["git", ...args], { cwd: root });
  if (done.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${done.stderr.toString().trim()}`);
  return done.stdout.toString();
}

/** Every worker transcript written in the last DAYS days. */
function transcripts(projects: string): string[] {
  const since = Date.now() - DAYS * 86_400_000;
  return readdirSync(projects)
    .filter((name) => name.includes(WORKER_PROJECT))
    .flatMap((name) => readdirSync(join(projects, name)).filter((f) => f.endsWith(".jsonl")).map((f) => join(projects, name, f)))
    .filter((file) => statSync(file).mtimeMs >= since);
}

/** The base's toolkit rules, from a copy of its source in `dir`. */
async function baseVerdict(root: string, dir: string): Promise<Verdict> {
  const tar = join(dir, "base.tar");
  git(["archive", "--format=tar", "-o", tar, git(["merge-base", BASE, "HEAD"], root).trim(), "src", "package.json"], root);
  const copy = join(dir, "base");
  mkdirSync(copy);
  const unpacked = Bun.spawnSync(["tar", "-xf", tar, "-C", copy]);
  if (unpacked.exitCode !== 0) throw new Error(`tar failed: ${unpacked.stderr.toString().trim()}`);
  symlinkSync(join(root, "node_modules"), join(copy, "node_modules"));
  return ((await import(join(copy, "src/policy/toolkit.ts"))) as { toolkitVerdict: Verdict }).toolkitVerdict;
}

async function main(): Promise<number> {
  const root = resolve(import.meta.dir, "..");
  const show = process.argv[2] === "--show" ? process.argv[3] : undefined;
  const projects = join(homedir(), ".claude", "projects");
  const byCommand = new Map<string, Recorded>();
  for (const file of transcripts(projects)) for (const recorded of recordedCommands(readFileSync(file, "utf8"))) byCommand.set(recorded.command, recorded);
  if (byCommand.size === 0) throw new Error(`no worker transcripts of the last ${DAYS} days under ${projects}: nothing was replayed`);

  const dir = mkdtempSync(join(tmpdir(), "flowryn-replay-"));
  let changes: Map<string, RuleChange>;
  try {
    const { toolkitVerdict: after } = await import("../src/policy/toolkit.ts");
    const state = join(homedir(), ".flowryn");
    const paths: ToolkitPaths = { home: homedir(), flowrynBacklog: join(state, "data", "backlog.md"), flowrynTodos: join(state, "data", "todos.md"), flowrynDb: join(state, "state", "flowryn.db") };
    changes = changedVerdicts([...byCommand.values()], await baseVerdict(root, dir), after, paths);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  console.log(`replayed ${byCommand.size} commands workers ran in the last ${DAYS} days: ${changes.size === 0 ? "no verdict changed" : `${changes.size} rule(s) changed`}`);
  for (const [rule, change] of changes) {
    console.log(`  ${rule}: ${change.refused.length} newly refused, ${change.allowed.length} newly allowed`);
    if (rule === show) for (const [what, list] of Object.entries(change) as [string, Recorded[]][]) for (const r of list) console.log(`--- ${what}\n${redactSecrets(r.command)}`);
  }
  const touched = [...git(["diff", "--name-only", "--diff-filter=d", BASE, "--", NOTES_DIR], root).split("\n"), ...git(["ls-files", "--others", "--exclude-standard", NOTES_DIR], root).split("\n")].filter(Boolean);
  const said = new Set(touched.flatMap((file) => replayedRules(readFileSync(join(root, file), "utf8"))));
  const unsaid = [...changes.keys()].filter((rule) => !said.has(rule));
  if (unsaid.length === 0) return 0;
  console.error(`read what changed (bun scripts/replay-hooks.ts --show ${unsaid[0]}), then add "Replay: ${unsaid.join(", ")}" to this change's note in ${NOTES_DIR}/`);
  return 1;
}

if (import.meta.main) process.exit(await main());
