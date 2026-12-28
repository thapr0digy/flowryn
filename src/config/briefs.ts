import { FlowrynError } from "../api/errors.ts";
import { table, type FlowrynConfig } from "./config.ts";

/**
 * `[briefs]` (docs/notes/2026-11-05-workers-get-rich-hx.md): whether Flowryn
 * enforces structured briefs, design build specs and build handoffs. On by
 * default; test homes turn it off unless a test asks for it, so the rest of
 * the suite keeps its one-line fake bodies.
 */
export interface BriefsConfig {
  enforce: boolean;
}

export const DEFAULT_BRIEFS: BriefsConfig = { enforce: true };

export function briefsConfig(config: Pick<FlowrynConfig, "extra">): BriefsConfig {
  const raw = table(config.extra.briefs, "[briefs]");
  for (const key of Object.keys(raw)) if (!(key in DEFAULT_BRIEFS)) throw new FlowrynError("config_invalid", `[briefs] ${key} is not a known setting`);
  if (raw.enforce !== undefined && typeof raw.enforce !== "boolean") throw new FlowrynError("config_invalid", "[briefs] enforce must be true or false");
  return { enforce: raw.enforce ?? DEFAULT_BRIEFS.enforce };
}
