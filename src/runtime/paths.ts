import { realpathSync } from "node:fs";
import { sep } from "node:path";

/**
 * Whether `path` lies strictly inside the directory `root`, by spelling alone: give both absolute and
 * normalized (real-path them first when a symlink must not lead out). `root` may end in a separator;
 * `root` itself is not under it (isAtOrUnder counts it).
 */
export function isUnder(path: string, root: string): boolean {
  return path !== root && path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** `root` itself, or a path inside it (isUnder). */
export function isAtOrUnder(path: string, root: string): boolean {
  return path === root || isUnder(path, root);
}

/** isUnder once both are real-pathed, so no symlink leads out; false when either does not exist. */
export function realUnder(path: string, root: string): boolean {
  try {
    return isUnder(realpathSync(path), realpathSync(root));
  } catch {
    return false;
  }
}
