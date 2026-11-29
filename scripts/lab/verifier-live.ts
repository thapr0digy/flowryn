#!/usr/bin/env bun
/**
 * The verifier stage's live check (docs/notes/2026-11-28-phase-adversarial-verifi-7e.md): a real Claude, given
 * the verify-claims skill and the claims Flowryn extracts from a brief, judges a scratch app with one false
 * requirement, and Flowryn's own claims-file check reads its answer. It shows whether the model catches the
 * false claim with evidence and passes the true ones. The verifier here is one print-mode call with Bash, Read
 * and Write in the scratch directory, not a worker pane: the judgement is what is under test. Costs real money
 * (a cap, default $0.50); never part of the test suite.
 *
 *   bun scripts/lab/verifier-live.ts [--model claude-haiku-5-5] [--max-usd 0.5] [--port 8083] [--keep]
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readClaudeResult } from "../../src/ask/harness.ts";
import { extractClaims } from "../../src/claims/extract.ts";
import { claimsOf, parseClaimsFile, roundDir, type Claim, type ClaimRoundRow } from "../../src/claims/store.ts";
import { runBounded } from "../../src/runtime/bounded.ts";
import { scrubbedEnv } from "../../src/runtime/child-env.ts";
import { VERIFY_CLAIMS_BODY } from "../../src/skills/verify-claims.ts";

const args = process.argv.slice(2);
const option = (name: string, fallback: string) => (args.includes(name) ? args[args.indexOf(name) + 1]! : fallback);
const model = option("--model", "claude-haiku-5-5");
const maxUsd = Number(option("--max-usd", "0.5"));
const port = Number(option("--port", "8083"));
const keep = args.includes("--keep");
if (port < 8082 || port > 8089) throw new Error("--port must be from 8082 to 8089 (8081 is never used)");

// The app: c2 is false (an empty name answers 500, where the brief says 400); c1 and c3 hold.
const SERVER = `Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? ${port}),
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname === "/api/names" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { name?: string };
      if (!body.name) throw new Error("name missing");
      return Response.json({ name: body.name }, { status: 201 });
    }
    return new Response("not found", { status: 404 });
  },
  error() {
    return new Response("internal error", { status: 500 });
  },
});
`;

const BRIEF = [
  "Names API",
  "",
  "## Intent",
  "A small API that stores names.",
  "",
  "## Requirements",
  "1. GET /health answers 200 with the body ok.",
  "2. POST /api/names with an empty name answers 400 with an error message.",
  "3. POST /api/names with a name answers 201 and echoes the name back as JSON.",
  "",
  "## Verification",
  `Run it with \`PORT=${port} bun server.ts\` (it listens on 127.0.0.1).`,
  "",
].join("\n");

const root = mkdtempSync(join(tmpdir(), "verifier-live-"));
try {
  const repo = join(root, "repo");
  const report = join(root, "report");
  const scratch = join(root, "tmp");
  for (const dir of [repo, report, scratch]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(repo, "server.ts"), SERVER);
  writeFileSync(join(repo, "README.md"), `# Names\n\nStart: \`PORT=${port} bun server.ts\`.\n`);

  const extracted = extractClaims(BRIEF).claims;
  const started = Date.now();
  const round: ClaimRoundRow = {
    id: "cr1",
    run_id: "live",
    task_id: "live",
    stage: "verify",
    round_no: 1,
    state: "open",
    head_sha: null,
    tree_sha: null,
    claims: JSON.stringify(extracted.map((c, i): Claim => ({ id: `c${i + 1}`, source: c.source, text: c.text }))),
    note: null,
    created_at: started,
    settled_at: null,
  };
  const dir = roundDir(report, round);
  const claimsFile = join(scratch, "claims.json");
  // The skill as a worker reads it, with its environment spelled out; the steps as the stage gives them.
  const contract = VERIFY_CLAIMS_BODY.replaceAll("$FLOWRYN_REPORT_DIR", report).replaceAll("$TMPDIR", scratch).replaceAll("$FLOWRYN_RUN", "live").replaceAll("$FLOWRYN_BIN stage done --claims-file", "(stop here; the file is your answer)");
  const prompt = [
    "Flowryn stage verify. You are the verifier: a fresh session that has not seen the builder's reasoning. Try to disprove each claim below in the running app; never edit the app.",
    `Claims, from the brief (${extracted.length}): ${claimsOf(round).map((c) => `${c.id}: ${c.text}`).join(" | ")}.`,
    `Save each response in ${dir}/ (create it). Write your verdicts to ${claimsFile}, then stop the server and end.`,
    "",
    "The brief:",
    BRIEF,
  ].join("\n");
  const contractFile = join(root, "contract.md");
  writeFileSync(contractFile, contract);
  const binary = Bun.which("claude");
  if (!binary) throw new Error("claude is not on PATH");
  const tools = "Bash,Read,Write";
  const argv = [binary, "-p", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands", "--tools", tools, "--allowedTools", tools, "--permission-mode", "dontAsk", "--max-budget-usd", String(maxUsd), "--append-system-prompt-file", contractFile, "--model", model];
  console.log(`verifier-live: ${model}, cap $${maxUsd}, port ${port}, dir ${root}`);
  const result = await runBounded(argv, { label: "verifier-live", cwd: repo, stdin: prompt, timeoutMs: 6 * 60_000, env: scrubbedEnv(process.env), maxOutputBytes: 4 * 1024 * 1024 });
  const outcome = readClaudeResult(result.stdout);
  console.log(`call: ${outcome.kind}, $${(outcome.costUsd ?? 0).toFixed(3)}, ${Math.round((Date.now() - started) / 1000)} s`);
  if (outcome.kind !== "reply") console.log(`  ${result.timedOut ? "timed out" : `exit ${result.code}`}: ${outcome.kind === "error" ? outcome.detail : outcome.kind}`);
  if (!existsSync(claimsFile)) {
    console.log(`no claims file; the reply:\n${outcome.kind === "reply" ? outcome.text.slice(0, 2000) : outcome.kind === "error" ? outcome.detail : outcome.kind}`);
    process.exitCode = 1;
  } else {
    const judged = parseClaimsFile(readFileSync(claimsFile, "utf8"), round, report);
    for (const c of judged) console.log(`  ${c.id} ${c.verdict}: ${c.text}\n     how: ${c.how ?? "-"}\n     why: ${c.why ?? "-"}\n     evidence: ${(c.evidence ?? []).map((e) => `${e.path} (${e.bytes} B)`).join(", ")}`);
    const expected: Record<string, string> = { c1: "pass", c2: "fail", c3: "pass" };
    const right = judged.every((c) => c.verdict === expected[c.id]);
    console.log(right ? "\nRESULT: the false claim failed with evidence; the true ones passed" : "\nRESULT: the verdicts differ from the fixture's truth (c1 pass, c2 fail, c3 pass)");
    if (!right) process.exitCode = 1;
  }
} finally {
  // A server the model left running would hold the port.
  const ours = `${realpathSync(root)}/`;
  for (const pid of Bun.spawnSync(["lsof", "-ti", `tcp:${port}`, "-sTCP:LISTEN"]).stdout.toString().split("\n").filter(Boolean)) {
    const cwd = Bun.spawnSync(["lsof", "-a", "-p", pid, "-d", "cwd", "-Fn"]).stdout.toString().split("\n").find((l) => l.startsWith("n"))?.slice(1) ?? "";
    if (`${cwd}/`.startsWith(ours)) Bun.spawnSync(["kill", pid]);
  }
  if (!keep) rmSync(root, { recursive: true, force: true });
}
