/**
 * Reading the JSON object a model was asked to reply with (docs/notes/2026-11-28-phase-fan-out-p9.md, "Reading a
 * reply"): the review panel's lenses and lead, and the gate validator, all read their replies here. A model often
 * puts prose before the object, a code fence around it or text after it; plain code finds the object anyway. The
 * reply is parsed as data, never run, and each caller then checks the object's shape strictly.
 */

/** At most this many `{` are tried as an object's start, so reading a reply full of braces stays bounded. */
const MAX_OBJECT_STARTS = 256;

/** One past the `}` that closes the object opening at `start` (braces counted outside JSON strings); -1 if it never closes. */
function objectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The first complete JSON object in a model's reply that `fits` (the contract's top-level key is there): the whole
 * reply, or one wrapped in prose, a code fence or trailing text. Null when the reply holds none. A complete object
 * that does not fit is skipped whole (its insides are not looked at), so one nested in it never counts.
 */
export function replyObject(text: string, fits: (value: Record<string, unknown>) => boolean): Record<string, unknown> | null {
  let start = text.indexOf("{");
  for (let tries = 0; start !== -1 && tries < MAX_OBJECT_STARTS; tries++) {
    const end = objectEnd(text, start);
    const value = end === -1 ? undefined : parsed(text.slice(start, end));
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      if (fits(value as Record<string, unknown>)) return value as Record<string, unknown>;
      start = text.indexOf("{", end);
    } else start = text.indexOf("{", start + 1);
  }
  return null;
}
