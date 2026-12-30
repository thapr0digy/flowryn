import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GO_TEST_NO_OWN_TIMEOUT } from "./laws.ts";

/**
 * Recommended verify steps. First, the `[projects.flowryn] verify` block for this
 * repository (docs/notes/2026-11-08-adopt-the-parallel-vi.md): pure data the note
 * prints, and test/unit/verify-recommended.test.ts checks the note against it and
 * the contract checks' globs against the code they gate. Second, the lean block
 * `project add` and `flowryn verify` suggest for any repository by its stack
 * (suggestVerify, docs/notes/2026-11-29-phase-lean-verify-rs.md). The leader
 * applies either to config.toml; neither runs on its own.
 */

/**
 * The worker-path globs that gate the contract checks. `flowryn doctor --contracts`
 * starts a scratch daemon, and through it imports nearly every `src/` folder
 * (lifecycle, harness, sched, daemon, db, config, policy, ...); the worker calls the
 * CLI verbs and runs the bridges. So every source file is on the path, plus the
 * Pi gate's scripted model (spikes/pi/lib, imported by the binary), the build
 * script and what the build and the dependency set read. Only docs, tests,
 * fixtures, the other spikes and scripts changes skip the checks.
 */
export const WORKER_PATH_GLOBS = ["src/**", "spikes/pi/lib/**", "scripts/build.sh", "package.json", "bun.lock", "bunfig.toml", "tsconfig.json"] as const;

/** The hook's rules: a change to them is replayed over the commands workers really ran (scripts/replay-hooks.ts). */
export const HOOK_POLICY_GLOB = "src/policy/**";

/**
 * Parallel test workers per verify, with one verify at a time (`[capacity] validation = 1`): the suite
 * is CPU-bound on the 12-core Mac, so two at once took about twice as long each and flaked (the note's "Two at once").
 */
export const VERIFY_TEST_JOBS = 8;

/** The `[capacity] validation` this block is measured for. */
export const VERIFY_VALIDATION_CAP = 1;

/** Twice the 15 minute target: a hung step is caught sooner than at 75, a loaded run is not cut. */
export const VERIFY_TIMEOUT_MIN = 30;

const quote = (text: string) => JSON.stringify(text);

/** The block as the leader pastes it into config.toml. */
export function recommendedVerifyToml(jobs = VERIFY_TEST_JOBS): string {
  const globs = `[${WORKER_PATH_GLOBS.map(quote).join(", ")}]`;
  const contract = (harness: string) => `    { run = ${quote(`./dist/flowryn doctor --contracts --verify-only --harness ${harness}`)}, when_changed = ${globs} },`;
  return [
    "[projects.flowryn]",
    "verify = [",
    '  "bun install --frozen-lockfile",',
    '  ["bun run typecheck", "npx oxlint", "bun run build"],',
    "  [",
    contract("claude"),
    contract("pi"),
    `    { run = ${quote("bun scripts/replay-hooks.ts")}, when_changed = [${quote(HOOK_POLICY_GLOB)}] },`,
    "  ],",
    `  ${quote(`FLOWRYN_TEST_JOBS=${jobs} bun run test:unit`)},`,
    `  ${quote(`FLOWRYN_TEST_JOBS=${jobs} bun run test:integration`)},`,
    "]",
    'verify_binary = "dist/flowryn"',
    `verify_timeout_min = ${VERIFY_TIMEOUT_MIN}`,
  ].join("\n");
}

/** What suggestVerify reads of a checkout, by paths relative to its top level: whether a file exists, a file's text (null: none), and whether a binary is on PATH. */
export interface RepoProbe {
  exists(path: string): boolean;
  read(path: string): string | null;
  which(binary: string): string | null;
}

/** A probe of the checkout at `root` and of the daemon's PATH. */
export function checkoutProbe(root: string, which: (binary: string) => string | null = (binary) => Bun.which(binary)): RepoProbe {
  return {
    exists: (path) => existsSync(join(root, path)),
    read(path) {
      const file = join(root, path);
      return existsSync(file) ? readFileSync(file, "utf8") : null;
    },
    which,
  };
}

/** The ref a suggested step diffs against: origin's copy of the default branch, or the local branch for a project with no remote. */
export function verifyBase(project: { repo_url: string; default_branch: string }): string {
  return project.repo_url ? `origin/${project.default_branch}` : project.default_branch;
}

type SuggestedStep = string | { run: string; when_changed: string[] };

interface PackageManager {
  name: string;
  lockfiles: string[];
  install: string;
  run: string;
}

/** By lockfile, so the install the suggestion names is the one the repository pins. */
const PACKAGE_MANAGERS: PackageManager[] = [
  { name: "bun", lockfiles: ["bun.lock", "bun.lockb"], install: "bun install --frozen-lockfile", run: "bun run" },
  { name: "pnpm", lockfiles: ["pnpm-lock.yaml"], install: "pnpm install --frozen-lockfile", run: "pnpm run" },
  { name: "yarn", lockfiles: ["yarn.lock"], install: "yarn install --frozen-lockfile", run: "yarn run" },
  { name: "npm", lockfiles: ["package-lock.json"], install: "npm ci", run: "npm run" },
];

/** Folders that hold a separate web front end, checked only when a file in them changed. */
export const UI_DIRS = ["ui", "web", "frontend"] as const;

/** package.json scripts a suggestion runs, in order, when the repository defines them: a format check, then the build-time checks. */
const FORMAT_SCRIPTS = ["format:check", "fmt:check"];
const CHECK_SCRIPTS = ["typecheck", "lint", "build"];

const GO_GLOBS = ["**/*.go"];

/** The Go files the change touches against `base` (`deleted: true`: also each deleted file and each renamed file's old path; `false`: only those still present), leaving out `testdata/` fixtures, which Go itself ignores. */
const changedGo = (base: string, { deleted }: { deleted: boolean }) =>
  `git diff --name-only ${deleted ? "--no-renames" : "--diff-filter=d"} ${base}...HEAD -- '*.go' ':!testdata/*' ':!*/testdata/*'`;

/** The packages the change touches, a deleted or moved-away file's included, that `go test` accepts: no removed folder, no build-tag-only folder, no folder of a nested module. */
const changedGoPackages = (base: string) =>
  `dirs=$(${changedGo(base, { deleted: true })} | sed -e 's|/[^/]*$||' -e 's|^[^/]*\\.go$|.|' | sort -u | sed 's|^|./|'); ` +
  `[ -z "$dirs" ] || pkgs=$(go list -e -f '{{if not .Error}}{{.ImportPath}}{{end}}' $dirs) || exit 1`;

interface JsProject {
  manager: PackageManager;
  scripts: Set<string>;
}

/** The package in `dir` ("" for the top level), when it has a package.json and a lockfile that names its manager. An unparseable package.json adds a comment and counts as having no scripts. */
function jsProject(probe: RepoProbe, dir: string, comments: string[]): JsProject | null {
  const at = (file: string) => (dir ? `${dir}/${file}` : file);
  const manifest = probe.read(at("package.json"));
  if (manifest === null) return null;
  const manager = PACKAGE_MANAGERS.find((m) => m.lockfiles.some((lockfile) => probe.exists(at(lockfile))));
  if (!manager) return null;
  let scripts: unknown;
  try {
    scripts = (JSON.parse(manifest) as { scripts?: unknown }).scripts;
  } catch {
    comments.push(`# ${at("package.json")} is not valid JSON: its scripts could not be read, so none are suggested`);
    scripts = undefined;
  }
  return { manager, scripts: new Set(typeof scripts === "object" && scripts !== null ? Object.keys(scripts) : []) };
}

export interface VerifySuggestion {
  /** The stacks found, such as ["go", "bun (ui)"]; empty: none known. */
  stacks: string[];
  /** The `[projects.<id>]` block to paste into config.toml, with a comment line for each thing it could not suggest. */
  toml: string;
}

/**
 * A lean verify block for the repository `probe` reads (docs/notes/2026-11-29-phase-lean-verify-rs.md):
 * format check, gitleaks over the commits since `base`, build, only the tests the change touches,
 * and a UI build only when the UI folder changed. Never a full test suite.
 */
export function suggestVerify(projectId: string, base: string, probe: RepoProbe): VerifySuggestion {
  const stacks: string[] = [];
  const comments: string[] = [];
  const setup: string[] = [];
  const checks: SuggestedStep[] = [];
  const tests: SuggestedStep[] = [];
  const ui: SuggestedStep[] = [];

  if (probe.exists("go.mod")) {
    stacks.push("go");
    checks.push({ run: `files=$(${changedGo(base, { deleted: false })}); out=$([ -z "$files" ] || gofmt -l $files); [ -z "$out" ] || { echo "not gofmt-formatted: $out"; exit 1; }`, when_changed: GO_GLOBS });
    checks.push("go build ./...");
    tests.push({ run: `${changedGoPackages(base)}; [ -z "$pkgs" ] || go test ${GO_TEST_NO_OWN_TIMEOUT} $pkgs`, when_changed: GO_GLOBS });
  }

  const js = jsProject(probe, "", comments);
  if (js) {
    stacks.push(js.manager.name);
    setup.push(js.manager.install);
    const format = FORMAT_SCRIPTS.find((script) => js.scripts.has(script));
    const scripts = [...(format ? [format] : []), ...CHECK_SCRIPTS.filter((script) => js.scripts.has(script))];
    checks.push(...scripts.map((script) => `${js.manager.run} ${script}`));
    if (!format) comments.push(`# package.json has no ${FORMAT_SCRIPTS.join(" or ")} script: add your format check`);
    if (js.manager.name === "bun") tests.push(`bun test --changed=${base}`);
    else comments.push(`# ${js.manager.name} has no built-in changed-only test run: add one that runs only the tests the change touches (never the full suite)`);
  }

  for (const dir of UI_DIRS) {
    const app = jsProject(probe, dir, comments);
    const build = app && ["build", "typecheck"].find((script) => app.scripts.has(script));
    if (!app || !build) continue;
    stacks.push(`${app.manager.name} (${dir})`);
    ui.push({ run: `cd ${dir} && ${app.manager.install} && ${app.manager.run} ${build}`, when_changed: [`${dir}/**`] });
  }

  if (stacks.length === 0) comments.push("# no known stack (go.mod, or package.json with a lockfile): add its format check, build and the tests the change touches");
  if (!probe.which("gitleaks")) comments.push("# gitleaks is not on PATH: install it (brew install gitleaks), or its step fails every verify");
  checks.push(`gitleaks git --redact --no-banner --log-opts=${base}..HEAD`);

  const items: (SuggestedStep | SuggestedStep[])[] = [...setup, checks.length === 1 ? checks[0]! : checks, ...tests, ...ui];
  return { stacks, toml: [`[projects.${projectId}]`, ...comments, "verify = [", ...items.flatMap(tomlItem), "]"].join("\n") };
}

/** The suggestion for a registered project's checkout, as `project add` and `flowryn verify` show it. */
export function suggestProjectVerify(project: { id: string; path: string; repo_url: string; default_branch: string }): VerifySuggestion {
  return suggestVerify(project.id, verifyBase(project), checkoutProbe(project.path));
}

function tomlStep(step: SuggestedStep): string {
  if (typeof step === "string") return quote(step);
  return `{ run = ${quote(step.run)}, when_changed = [${step.when_changed.map(quote).join(", ")}] }`;
}

function tomlItem(item: SuggestedStep | SuggestedStep[]): string[] {
  if (!Array.isArray(item)) return [`  ${tomlStep(item)},`];
  return ["  [", ...item.map((step) => `    ${tomlStep(step)},`), "  ],"];
}
