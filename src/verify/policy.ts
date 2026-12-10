import { createHash } from "node:crypto";
import type { VerifyConfig, VerifyItem } from "./config.ts";

/**
 * A verify policy's identity (docs/notes/2026-10-13-next-steps-md-y4.md): a
 * hash of the ordered steps and the required artifact, recorded with each
 * verification, so a result counts only for the policy it ran under.
 * Formatting noise in a step does not change it; a changed, added, removed
 * or reordered step, or a changed artifact, does. The time limit is not part
 * of it: it does not change what a pass proved. A parallel group is hashed as
 * a nested list, so a flat list hashes exactly as it did before groups existed.
 * A review step's reviewer (harness and model) is part of it, since another
 * reviewer proves something else; its spend cap and deadline are not, like the
 * time limit. A config with no review step hashes exactly as before it existed.
 */

const TAG = "flowryn-verify-policy";
const ENCODING = 1;

/**
 * A step with its formatting noise removed: trimmed, and each run of spaces
 * and tabs outside quotes collapsed to one space. Whitespace inside quotes or
 * after a backslash is part of an argument and kept; so are newlines, which
 * separate commands in /bin/sh.
 */
export function normalizeStep(step: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  let pendingSpace = false;
  const text = step.trim();
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === null && (ch === " " || ch === "\t")) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    out += ch;
    if (ch === "\\" && quote !== "'" && i + 1 < text.length) {
      out += text[++i]!;
      continue;
    }
    if (quote === null && (ch === "'" || ch === '"')) quote = ch;
    else if (quote !== null && ch === quote) quote = null;
  }
  return out;
}

type CanonicalStep = string | { run: string; when_changed: readonly string[] };

/**
 * The normalized steps, groups nested. A step with `when_changed` globs is `{ run, when_changed }`,
 * since a pass that skipped it proves less; a list without any hashes exactly as before the option existed.
 */
function canonicalSteps(config: Pick<VerifyConfig, "steps" | "when_changed">): (CanonicalStep | CanonicalStep[])[] {
  let flat = 0;
  const one = (step: string): CanonicalStep => {
    const when = config.when_changed?.[flat++] ?? null;
    return when ? { run: normalizeStep(step), when_changed: when } : normalizeStep(step);
  };
  return config.steps.map((item: VerifyItem) => (typeof item === "string" ? one(item) : item.map(one)));
}

/** "vp1:<sha256 hex>" of the normalized steps, in order, and the artifact. */
export function verifyPolicyId(config: Pick<VerifyConfig, "steps" | "binary" | "when_changed" | "kind"> & { review?: VerifyConfig["review"] }): string {
  const parts: unknown[] = [TAG, ENCODING, canonicalSteps(config), config.binary];
  if (config.review) parts.push({ reviewer: config.review.harness, model: config.review.model });
  // A merge check proves something about a merge, not a head: the same steps hash apart from a verify's.
  if (config.kind) parts.push({ kind: config.kind });
  const canonical = JSON.stringify(parts);
  return `vp${ENCODING}:${createHash("sha256").update(canonical).digest("hex")}`;
}

/** The first hex digits, for messages. */
export function shortPolicy(id: string | null): string {
  return id === null ? "none recorded" : id.slice(0, 16);
}
