import { compileGlob, DOC_PATH } from "./changed.ts";

/** Which changed files make a change risky enough for the verifier stage: plain path rules, so no model is asked. */

const NAMES = ["auth", "authn", "authz", "oauth", "login", "session", "sessions", "permission", "permissions", "policy", "policies", "security", "crypto", "secrets",
  "billing", "payment", "payments", "migration", "migrations", "scheduler", "sched", "queue", "lease", "leases", "lock", "locks"].join(",");

export const RISKY_PATHS: readonly string[] = [`**/{${NAMES}}/**`, `**/{${NAMES}}.*`, "**/*.sql", ".github/workflows/**"];

/** The files that match any of the globs, ignoring case; documentation never does. */
export function riskyFiles(globs: readonly string[], files: readonly string[]): string[] {
  // Case is ignored by flag: lower-casing a glob would break a class such as [A-_].
  const compiled = globs.map((glob) => new RegExp(compileGlob(glob).source, "i"));
  return files.filter((file) => !DOC_PATH.test(file) && compiled.some((re) => re.test(file)));
}
