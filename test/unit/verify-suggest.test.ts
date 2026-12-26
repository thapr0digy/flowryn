import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverVerb } from "../../src/api/registry.ts";
import { parseConfig } from "../../src/config/config.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { anyMatches } from "../../src/verify/changed.ts";
import { verifyConfig } from "../../src/verify/config.ts";
import { checkoutProbe, suggestVerify, verifyBase, type RepoProbe } from "../../src/verify/recommended.ts";

/**
 * The lean verify block `project add` and `flowryn verify` suggest by stack
 * (docs/notes/2026-11-29-phase-lean-verify-rs.md): format check, gitleaks over the
 * change, build, only the tests the change touches, a UI build only when the UI
 * folder changed, and never a full suite.
 */

const BASE = "origin/main";
const GITLEAKS = `gitleaks git --redact --no-banner --log-opts=${BASE}..HEAD`;
const CHANGED_GO = `git diff --name-only --diff-filter=d ${BASE}...HEAD -- '*.go' ':!testdata/*' ':!*/testdata/*'`;

/** A checkout made of `files` (path -> text), with gitleaks on PATH unless told otherwise. */
function probe(files: Record<string, string>, gitleaks = true): RepoProbe {
  return { exists: (path) => path in files, read: (path) => files[path] ?? null, which: (binary) => (binary === "gitleaks" && gitleaks ? "/usr/local/bin/gitleaks" : null) };
}

const pkg = (scripts: Record<string, string>) => JSON.stringify({ name: "app", scripts });

/** The suggestion read back through the real config parser: what the user gets after pasting it. */
function parsed(files: Record<string, string>, gitleaks = true) {
  const suggestion = suggestVerify("app", BASE, probe(files, gitleaks));
  return { suggestion, verify: verifyConfig(parseConfig(suggestion.toml, "/h"), "app")! };
}

describe("suggestVerify", () => {
  test("a Go repository: gofmt and go build beside gitleaks, then go test of the changed packages only", () => {
    const { suggestion, verify } = parsed({ "go.mod": "module x\n" });
    expect(suggestion.stacks).toEqual(["go"]);
    expect(suggestion.toml).not.toContain("#");
    expect(verify.steps).toEqual([[`files=$(${CHANGED_GO}); out=$([ -z "$files" ] || gofmt -l $files); [ -z "$out" ] || { echo "not gofmt-formatted: $out"; exit 1; }`, "go build ./...", GITLEAKS], expect.stringContaining("go test -timeout=0 $pkgs")]);
    expect(verify.when_changed).toEqual([["**/*.go"], null, null, ["**/*.go"]]);
  });

  test("a Bun/TypeScript repository: install, its own format and build scripts beside gitleaks, then bun test --changed", () => {
    const { suggestion, verify } = parsed({ "package.json": pkg({ "format:check": "x", typecheck: "tsc", lint: "oxlint", build: "x", test: "bun test" }), "bun.lock": "" });
    expect(suggestion.stacks).toEqual(["bun"]);
    expect(suggestion.toml).not.toContain("#");
    expect(verify.steps).toEqual([
      "bun install --frozen-lockfile",
      ["bun run format:check", "bun run typecheck", "bun run lint", "bun run build", GITLEAKS],
      `bun test --changed=${BASE}`,
    ]);
    expect(verify.when_changed).toBeUndefined();
  });

  test("a repository with no known stack: gitleaks alone, and a comment saying what to add", () => {
    const { suggestion, verify } = parsed({ "README.md": "hi" });
    expect(suggestion.stacks).toEqual([]);
    expect(suggestion.toml).toContain("# no known stack");
    expect(verify.steps).toEqual([GITLEAKS]);
  });

  test("a missing gitleaks is reported in the block, and its step stays, so a verify fails rather than skips it", () => {
    const { suggestion, verify } = parsed({ "go.mod": "" }, false);
    expect(suggestion.toml).toContain("# gitleaks is not on PATH");
    expect(verify.steps.flat()).toContain(GITLEAKS);
  });

  test("a UI folder gets its own build, run only when a file in it changed", () => {
    const { suggestion, verify } = parsed({ "go.mod": "", "ui/package.json": pkg({ build: "vite build" }), "ui/package-lock.json": "{}" });
    expect(suggestion.stacks).toEqual(["go", "npm (ui)"]);
    expect(verify.steps.at(-1)).toBe("cd ui && npm ci && npm run build");
    expect(verify.when_changed?.at(-1)).toEqual(["ui/**"]);
  });

  test("a package.json that is not valid JSON is reported, and no scripts are guessed for it", () => {
    const { suggestion, verify } = parsed({ "package.json": "{ not json", "bun.lock": "", "web/package.json": "{", "web/yarn.lock": "" });
    expect(suggestion.toml).toContain("# package.json is not valid JSON");
    expect(suggestion.toml).toContain("# web/package.json is not valid JSON");
    expect(verify.steps).toEqual(["bun install --frozen-lockfile", GITLEAKS, `bun test --changed=${BASE}`]);
  });

  test("a non-Bun package says it has no changed-only test run, and a package without a format script says so", () => {
    const { suggestion, verify } = parsed({ "package.json": pkg({ build: "x", test: "jest" }), "pnpm-lock.yaml": "" });
    expect(suggestion.toml).toContain("# pnpm has no built-in changed-only test run");
    expect(suggestion.toml).toContain("# package.json has no format:check or fmt:check script");
    expect(verify.steps).toEqual(["pnpm install --frozen-lockfile", ["pnpm run build", GITLEAKS]]);
  });

  test("never a full suite", () => {
    const { verify } = parsed({ "go.mod": "", "package.json": pkg({ test: "bun test", typecheck: "tsc" }), "bun.lock": "" });
    const steps = verify.steps.flat();
    for (const full of ["bun test", "go test ./...", "bun run test", "npm test"]) expect(steps).not.toContain(full);
  });

  test("the Go glob matches files at the top level and in packages", () => {
    expect(anyMatches(["**/*.go"], ["main.go"])).toBe(true);
    expect(anyMatches(["**/*.go"], ["cmd/x/y.go"])).toBe(true);
    expect(anyMatches(["**/*.go"], ["go.mod"])).toBe(false);
  });

  test("the base is origin's default branch, or the local one for a project with no remote", () => {
    expect(verifyBase({ repo_url: "git@github.com:o/r.git", default_branch: "main" })).toBe("origin/main");
    expect(verifyBase({ repo_url: "", default_branch: "trunk" })).toBe("trunk");
  });
});

describe("the Go changed-packages step in a real checkout", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fw-verify-suggest-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (cmd: string[], cwd = dir) => {
    const out = Bun.spawnSync(cmd, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    if (out.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${out.stderr.toString()}`);
    return out.stdout.toString();
  };
  const write = (path: string, text: string) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  };

  // Real go and gofmt: what go list accepts as a package is the contract the step relies on.
  test.skipIf(!Bun.which("go") || !Bun.which("gofmt"))("the Go steps name each changed package once and skip testdata, build-tag-only folders, nested modules and removed folders, and keep a package that only lost a file, by deletion or by a move", () => {
    run(["git", "init", "-q", "-b", "main"]);
    write("go.mod", "module x\n");
    write("gone/a.go", "package gone\n");
    write("same/a.go", "package same\n");
    write("lib/a.go", "package lib\n");
    write("lib/helper.go", "package lib\n");
    write("old/a.go", "package old\n");
    write("old/moved.go", "package old\n\nfunc Moved() int { return 42 }\n");
    write("nested/go.mod", "module y\n");
    run(["git", "add", "."]);
    run(["git", "commit", "-qm", "base"]);
    run(["git", "checkout", "-qb", "work"]);
    write("main.go", "package main\n");
    write("cmd/x/a.go", "package x\n");
    write("cmd/x/b.go", "package x\n");
    write("pkg/parser/testdata/bad.go", "package  bad\n");
    write("tools/tools.go", "//go:build tools\n\npackage tools\n");
    write("nested/sub/s.go", "package sub\n");
    rmSync(join(dir, "gone/a.go"));
    rmSync(join(dir, "lib/helper.go"));
    mkdirSync(join(dir, "new/old"), { recursive: true });
    run(["git", "mv", "old/moved.go", "new/old/moved.go"]);
    run(["git", "add", "-A"]);
    run(["git", "commit", "-qm", "change"]);

    const bin = join(dir, ".bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "go"), `#!/bin/sh\n[ "$1" = test ] && { echo "go $*"; exit 0; }\nexec ${Bun.which("go")} "$@"\n`);
    chmodSync(join(bin, "go"), 0o755);
    const toml = suggestVerify("x", "main", checkoutProbe(dir)).toml;
    const [[gofmt], goTest] = verifyConfig(parseConfig(toml, "/h"), "x")!.steps as [string[], string];
    const sh = (step: string) => Bun.spawnSync(["/bin/sh", "-c", step], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });

    const format = sh(gofmt!);
    expect({ code: format.exitCode, out: format.stdout.toString() }).toEqual({ code: 0, out: "" });
    const goTestRun = sh(goTest);
    expect(goTestRun.exitCode).toBe(0);
    expect(goTestRun.stdout.toString().trim()).toBe("go test -timeout=0 x x/cmd/x x/lib x/new/old x/old");
  });
});

describe("project add", () => {
  let dir: string;
  let db: Db;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fw-project-add-"));
    db = openDb(join(dir, "flowryn.db"));
    migrate(db);
    writeFileSync(join(dir, "go.mod"), "module x\n");
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const add = (config: string, args: Record<string, unknown> = {}) =>
    tx(db, () =>
      serverVerb("project add")!.apply!({ db, now: () => 1, caller: { role: "human" }, config: () => parseConfig(config, "/tmp/fw-h") } as never, { path: dir, id: "app", mode: "local-only", ...args }, { path: dir, repoUrl: null, defaultBranch: "main" }),
    );

  test("a fresh config: the reply carries the suggestion for the checkout's stack, against the local branch", () => {
    const reply = add("");
    expect(reply.data.stack).toBe("go");
    expect(reply.data.verify_suggestion).toContain("[projects.app]");
    expect(reply.data.verify_suggestion).toContain("--log-opts=main..HEAD");
    expect(reply.hints?.[0]).toContain("verify_suggestion");
  });

  test("a project whose config already has verify steps: the reply is as before, with no suggestion", () => {
    const reply = add('[projects.app]\nverify = ["make check"]\n');
    expect(Object.keys(reply.data)).toEqual(["project"]);
    expect(reply.hints).toEqual(["flowryn project list", "flowryn project set app --mode <mode>"]);
  });

  test("a notes project gets no suggestion: it holds prose, with no stack to check", () => {
    expect(Object.keys(add("", { kind: "notes" }).data)).toEqual(["project"]);
  });
});
