/**
 * Naming a worker's own space in Herdr.app (src/runtime/hc/app-names.ts,
 * docs/notes/2026-12-14-hc-backend-s5.md "Names in Herdr.app"). The app's CLI
 * is an injected recorder and its home a temp folder: no real Herdr.app is reached.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { herdrAppHome, herdrAppNamer, MAX_SPACE_NAME, workerDisplayName, type AppNameTarget } from "../../src/runtime/hc/app-names.ts";
import type { CommandResult } from "../../src/policy/command.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A Herdr.app home; with `running`, its socket file is there (the app is open). */
function appHome(running: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "fw-herdr-app-"));
  dirs.push(dir);
  if (running) writeFileSync(join(dir, "herdr-app.sock"), "");
  return dir;
}

const target: AppNameTarget = { space: "sec-241-release-2m", name: "sec-241 · Release secrets" };
const ok: CommandResult = { code: 0, stdout: '{"space":"sec-241-release-2m"}', stderr: "" };
const noSpace: CommandResult = { code: 1, stdout: '{"error":"no space sec-241-release-2m"}', stderr: "" };

function namer(home: string, replies: (argv: string[]) => CommandResult, delaysMs = [1, 2, 3, 4]) {
  const calls: string[][] = [];
  const logs: string[] = [];
  const waits: number[] = [];
  const subject = herdrAppNamer({
    bin: "/apps/herdr-app",
    home,
    log: (line) => logs.push(line),
    run: async (argv) => {
      calls.push(argv);
      return replies(argv);
    },
    sleep: async (ms) => void waits.push(ms),
    delaysMs,
  })!;
  return { subject, calls, logs, waits };
}

describe("workerDisplayName", () => {
  test("a ticket-keyed task reads as its key and title; the title's own copy of the key goes", () => {
    expect(workerDisplayName("sec-241-release-2m", "SEC-241: Release secrets via a release environment")).toBe("sec-241 · Release secrets via a release environment");
    expect(workerDisplayName("sec-241-release-2m", "Release secrets")).toBe("sec-241 · Release secrets");
    expect(workerDisplayName("sec-2410-x-ab", "SEC-241 is not this key")).toBe("sec-2410 · SEC-241 is not this key");
  });

  test("a task without a ticket key keeps its whole id", () => {
    expect(workerDisplayName("herdr-desktop-shows-7p", "Herdr desktop shows each worker by its task")).toBe("herdr-desktop-shows-7p · Herdr desktop shows each worker by…");
    expect(workerDisplayName("fix-login-ab", "Fix login")).toBe("fix-login-ab · Fix login");
  });

  test("an empty title, or one that is only the id, leaves the short id", () => {
    expect(workerDisplayName("sec-241-release-2m", "")).toBe("sec-241");
    expect(workerDisplayName("fix-login-ab", "fix-login-ab")).toBe("fix-login-ab");
    expect(workerDisplayName("sec-241-release-2m", "SEC-241")).toBe("sec-241");
  });

  test("the name is capped, and escapes, controls and format characters never reach it", () => {
    const name = workerDisplayName("t-1", `${"long ".repeat(40)}\u001b]0;title\u0007\u202e\u2066`);
    expect(name.length).toBeLessThanOrEqual(MAX_SPACE_NAME);
    expect(name.endsWith("…")).toBe(true);
    // oxlint-disable-next-line no-control-regex -- the point is that none is left
    expect(/[\u0000-\u001f\u007f-\u009f\p{Cf}]/u.test(workerDisplayName("t-1", "a\u001b[2Jb\u0000c\u202ed\u200be\u2028f"))).toBe(false);
  });
});

describe("herdrAppNamer", () => {
  test("no herdr-app binary, no namer", () => {
    expect(herdrAppNamer({ bin: null, log: () => {} })).toBeNull();
  });

  test("Herdr.app's home is HERDR_APP_HOME, else ~/.config/herdr-app", () => {
    expect(herdrAppHome({ HERDR_APP_HOME: "/x/app" })).toBe("/x/app");
    expect(herdrAppHome({})).toMatch(/\/\.config\/herdr-app$/);
  });

  test("Herdr.app not running (no socket): nothing runs and nothing is logged", async () => {
    const { subject, calls, logs } = namer(appHome(false), () => ok);
    await subject.show(target);
    expect(calls).toEqual([]);
    expect(logs).toEqual([]);
  });

  test("names the task's space, as one JSON object in argv (no shell); the tab is never renamed", async () => {
    const { subject, calls, logs, waits } = namer(appHome(true), () => ok);
    await subject.show(target);
    expect(calls).toEqual([["/apps/herdr-app", "do", "space.rename", JSON.stringify({ id: "sec-241-release-2m", name: "sec-241 · Release secrets" })]]);
    expect(waits).toEqual([1]);
    expect(logs).toEqual([]);
  });

  test("the app shows a new terminal's space a moment later: tries again until the space exists", async () => {
    let tries = 0;
    const { subject, calls, logs, waits } = namer(appHome(true), () => (++tries < 3 ? noSpace : ok));
    await subject.show(target);
    expect(calls.map((c) => c[2])).toEqual(["space.rename", "space.rename", "space.rename"]);
    expect(waits).toEqual([1, 2, 3]);
    expect(logs).toEqual([]);
  });

  test("a space that never appears is logged once, after the last try, with the app's error", async () => {
    const { subject, calls, logs } = namer(appHome(true), () => noSpace);
    await subject.show(target);
    expect(calls).toHaveLength(4);
    expect(logs).toEqual(["herdr.app: could not name space sec-241-release-2m: no space sec-241-release-2m"]);
  });

  test("a failed run (timeout, missing binary) or a throw counts as a failed try, never escapes", async () => {
    const { subject, logs } = namer(appHome(true), () => {
      throw new Error("spawn failed");
    });
    await subject.show(target);
    expect(logs).toEqual(["herdr.app: could not name space sec-241-release-2m: spawn failed"]);
    const timedOut = namer(appHome(true), () => ({ code: 124, stdout: "", stderr: "herdr-app did not finish within 10000 ms\n" }));
    await timedOut.subject.show(target);
    expect(timedOut.logs).toEqual(["herdr.app: could not name space sec-241-release-2m: herdr-app did not finish within 10000 ms"]);
  });

  test("the app closing between tries stops the tries quietly", async () => {
    const home = appHome(true);
    const { subject, calls, logs } = namer(home, () => {
      rmSync(join(home, "herdr-app.sock"));
      return noSpace;
    });
    await subject.show(target);
    expect(calls).toHaveLength(1);
    expect(logs).toEqual([]);
  });
});
