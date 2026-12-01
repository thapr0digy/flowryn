import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CLEANUP } from "../../src/config/delivery.ts";
import { relinkedReport } from "../../src/lifecycle/landing.ts";
import { runCleanup } from "../../src/policy/cleanup.ts";
import { gitRunner } from "../../src/policy/git.ts";
import type { GitRunner, GuardInput } from "../../src/policy/landed.ts";
import { landScoutCommits, scoutLandingLine } from "../../src/policy/scout-landing.ts";

/** A scout's own commits before its worktree is cleaned (docs/notes/2026-12-01-a-scout-s-w2.md). */

const ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git: GitRunner = gitRunner(Bun.which("git") ?? "git", 60_000, ENV);
const BRANCH = "flowryn/scout-x";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function g(cwd: string, args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", env: { ...process.env, ...ENV } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function commit(cwd: string, file: string, text: string, message = `add ${file}`): string {
  writeFileSync(join(cwd, file), text);
  g(cwd, ["add", "--", file]);
  g(cwd, ["commit", "-q", "-m", message]);
  return g(cwd, ["rev-parse", "HEAD"]);
}

/** A primary checkout on main, and a scout's worktree on its own branch with one committed file. */
function scoutRepo(): { primary: string; worktree: string; tip: string } {
  dir = mkdtempSync(join(tmpdir(), "fw-scout-land-"));
  const primary = join(dir, "repo");
  g(dir, ["init", "-q", "-b", "main", primary]);
  commit(primary, "README.md", "readme\n", "init");
  const worktree = join(dir, "wt");
  g(primary, ["worktree", "add", "-q", "-b", BRANCH, worktree]);
  const tip = commit(worktree, "threat-model.md", "the model\n", "Add the threat model");
  return { primary, worktree, tip };
}

const onMain = (primary: string, sha: string) => Bun.spawnSync(["git", "merge-base", "--is-ancestor", sha, "refs/heads/main"], { cwd: primary }).exitCode === 0;
const branchTip = (primary: string) => Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${BRANCH}`], { cwd: primary }).stdout.toString().trim();

function land(primary: string, tip: string, mode: GuardInput["mode"] = "local-only", verifyGate = false) {
  return landScoutCommits(git, { guard: { mode, branch: BRANCH, defaultBranch: "main" }, primary, tip, verifyGate });
}

function cleanup(primary: string, worktree: string, mode: GuardInput["mode"], gitFor: GitRunner = git) {
  return runCleanup(
    { guard: { mode, kind: "scout", worktree, branch: BRANCH, defaultBranch: "main", repo: null, recordedPrUrl: null, discardApproved: false }, primary },
    { git: gitFor, forge: null, webUrl: "https://github.com", lsof: null, noMistakes: null, ps: async () => "", config: DEFAULT_CLEANUP, log: () => {} },
  );
}

describe("landing a scout's commits", () => {
  test("local-only: main fast-forwards to the scout's commit, and the line names the file and the commit", async () => {
    const { primary, tip } = scoutRepo();
    const landed = await land(primary, tip);
    expect(landed).toMatchObject({ landed: true, sha: tip, files: ["threat-model.md"] });
    expect(g(primary, ["rev-parse", "main"])).toBe(tip);
    expect(scoutLandingLine(landed, BRANCH, "main")).toBe(`committed threat-model.md landed on main at ${tip.slice(0, 8)}`);
  });

  test("local-only, main moved on: git's merge is made in the object store, then main fast-forwards to it", async () => {
    const { primary, tip } = scoutRepo();
    const moved = commit(primary, "other.md", "meanwhile\n");
    const landed = await land(primary, tip);
    expect(landed.landed).toBe(true);
    const sha = (landed as { sha: string }).sha;
    expect(g(primary, ["rev-parse", `${sha}^1`])).toBe(moved);
    expect(g(primary, ["rev-parse", `${sha}^2`])).toBe(tip);
    expect(onMain(primary, tip)).toBe(true);
    expect(g(primary, ["status", "--porcelain"])).toBe("");
  });

  test("a conflict with main keeps the commits off main and the checkout untouched", async () => {
    const { primary, tip } = scoutRepo();
    const moved = commit(primary, "threat-model.md", "a different model\n");
    const kept = await land(primary, tip);
    expect(kept).toMatchObject({ landed: false });
    expect((kept as { why: string }).why).toContain("conflicts in threat-model.md");
    expect(g(primary, ["rev-parse", "main"])).toBe(moved);
    expect(g(primary, ["status", "--porcelain"])).toBe("");
  });

  test("a project with a merge gate keeps them: a forge mode, or verify steps", async () => {
    const { primary, tip } = scoutRepo();
    const base = g(primary, ["rev-parse", "main"]);
    expect(await land(primary, tip, "direct-PR")).toMatchObject({ landed: false, why: "the project lands work through direct-PR, so its merge gate decides" });
    expect(await land(primary, tip, "no-mistakes")).toMatchObject({ landed: false });
    expect(await land(primary, tip, "local-only", true)).toMatchObject({ landed: false, why: "the project's verify steps gate main, so it lands as a ship" });
    expect(g(primary, ["rev-parse", "main"])).toBe(base);
  });

  test("a primary off main, or with changes to tracked files, keeps them", async () => {
    const { primary, tip } = scoutRepo();
    writeFileSync(join(primary, "README.md"), "edited\n");
    expect(((await land(primary, tip)) as { why: string }).why).toContain("uncommitted changes");
    g(primary, ["checkout", "-q", "--", "README.md"]);
    g(primary, ["checkout", "-q", "-b", "elsewhere"]);
    expect(((await land(primary, tip)) as { why: string }).why).toContain("is on elsewhere, not main");
  });

  test("an AI co-author line keeps them, as the merge gate refuses it", async () => {
    const { primary, worktree } = scoutRepo();
    const tip = commit(worktree, "more.md", "more\n", "More\n\nCo-Authored-By: Claude <noreply@anthropic.com>");
    const kept = await land(primary, tip);
    expect((kept as { why: string }).why).toContain(`an AI co-author line in ${tip.slice(0, 8)}`);
    expect(scoutLandingLine(kept, BRANCH, "main")).toStartWith(`branch kept: ${BRANCH} (committed more.md, threat-model.md not on main: an AI co-author line`);
  });
});

describe("cleaning a scout that committed", () => {
  test("local-only: the commit lands on main, then the worktree and the branch go", async () => {
    const { primary, worktree, tip } = scoutRepo();
    const outcome = await cleanup(primary, worktree, "local-only");
    expect(outcome).toMatchObject({ outcome: "removed", reason: "scout_clean", branchDeleted: true, scout: { landed: true, sha: tip } });
    expect(outcome.steps).toContain(`scout_landed:${tip}`);
    expect(onMain(primary, tip)).toBe(true);
    expect(branchTip(primary)).toBe("");
  });

  test("direct-PR: main is untouched, the worktree goes, the branch stays at the commit", async () => {
    const { primary, worktree, tip } = scoutRepo();
    const outcome = await cleanup(primary, worktree, "direct-PR");
    expect(outcome).toMatchObject({ outcome: "removed", reason: "scout_branch_kept", branchDeleted: false, scout: { landed: false, files: ["threat-model.md"] } });
    expect(outcome.steps).toContain("branch_kept");
    expect(onMain(primary, tip)).toBe(false);
    expect(branchTip(primary)).toBe(tip);
  });

  test("a worktree already gone: the branch's commits are judged, and kept", async () => {
    const { primary, worktree, tip } = scoutRepo();
    rmSync(worktree, { recursive: true, force: true });
    const outcome = await cleanup(primary, worktree, "direct-PR");
    expect(outcome).toMatchObject({ outcome: "removed", reason: "scout_branch_kept", branchDeleted: false });
    expect(branchTip(primary)).toBe(tip);
  });

  test("a commit made after the verdict is caught by the check before the branch is deleted", async () => {
    dir = mkdtempSync(join(tmpdir(), "fw-scout-late-"));
    const primary = join(dir, "repo");
    g(dir, ["init", "-q", "-b", "main", primary]);
    commit(primary, "README.md", "readme\n", "init");
    const worktree = join(dir, "wt");
    g(primary, ["worktree", "add", "-q", "-b", BRANCH, worktree]);
    let late = "";
    const racing: GitRunner = async (args, cwd, input) => {
      if (args[0] === "worktree" && args[1] === "remove" && !late) late = commit(worktree, "late.md", "late\n");
      return git(args, cwd, input);
    };
    const outcome = await cleanup(primary, worktree, "local-only", racing);
    expect(outcome).toMatchObject({ outcome: "removed", branchDeleted: false, scout: { landed: false, why: "it committed after the cleanup began" } });
    expect(branchTip(primary)).toBe(late);
  });
});

describe("a scout report's links into its cleaned worktree", () => {
  const where = { worktree: "/w/pool/slot", primary: "/src/offsec", branch: BRANCH };

  test("landed: they point at the same paths in the primary checkout", () => {
    expect(relinkedReport("See [the model](/w/pool/slot/docs/threat-model.md).\n", { ...where, landed: true })).toBe("See [the model](/src/offsec/docs/threat-model.md).\n");
  });

  test("kept: a note names the branch; a report with no such link is left alone", () => {
    const kept = relinkedReport("See /w/pool/slot/docs/threat-model.md\n", { ...where, landed: false })!;
    expect(kept).toStartWith("See /w/pool/slot/docs/threat-model.md\n\n> Flowryn:");
    expect(kept).toContain(`git -C /src/offsec show ${BRANCH}:<path>`);
    expect(relinkedReport("See /w/pool/slot-2/x.md\n", { ...where, landed: true })).toBeNull();
  });
});
