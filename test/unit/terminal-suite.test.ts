/**
 * The terminal contract suite (src/contracts/terminal-suite.ts) against the test fake in its hc
 * dialect, in a lab-shaped folder. The fake has no holder or core process to kill, so the suite's
 * lab-only steps are proven live (spikes/hc/contracts.sh); here they must fail cleanly.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { labCore, runTerminalSuite } from "../../src/contracts/terminal-suite.ts";
import { defaultHcSocket } from "../../src/runtime/hc/socket.ts";
import { FakeHerdr } from "../helpers/fake-herdr.ts";

const roots: string[] = [];
const fakes: FakeHerdr[] = [];
afterEach(async () => {
  for (const f of fakes.splice(0)) await f.stop();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** A folder shaped like spikes/lib/hc-lab.sh's: /tmp/flhc.*\/run/herdr-core/<session>.sock. */
function labRoot(): { root: string; socket: string } {
  const root = mkdtempSync("/tmp/flhc.");
  roots.push(root);
  mkdirSync(join(root, "run", "herdr-core"), { recursive: true });
  return { root, socket: join(root, "run", "herdr-core", "fl-lab-hc-t.sock") };
}

describe("terminal suite: where it may run", () => {
  test("only a lab core: the user's default core, a stray socket and a non-lab session are refused", async () => {
    const { root, socket } = labRoot();
    writeFileSync(socket, "");
    const lab = labCore(socket, { PATH: "/bin", HOME: "/h", HC_SCOPE: "user", FLOWRYN_TOKEN: "x" });
    expect(lab).toMatchObject({ root, session: "fl-lab-hc-t" });
    // Only the lab's own folders and session reach the hc CLI, nothing of the caller's hc scope or Flowryn identity.
    expect(Object.keys((lab as { env: Record<string, string> }).env).sort()).toEqual(["HC_SESSION", "HOME", "PATH", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "XDG_STATE_HOME"]);
    expect(labCore(defaultHcSocket({}))).toBeTypeOf("string");
    const other = join(root, "run", "herdr-core", "default.sock");
    writeFileSync(other, "");
    expect(labCore(other)).toContain("not a fl-lab-hc-* session");
    await expect(runTerminalSuite({ socket: other, hc: "/bin/false", log: () => {} })).rejects.toThrow("refusing the terminal suite");
  });
});

describe("terminal suite on the fake core", () => {
  test(
    "generation, env and cwd, exit events pass; the lab-only holder step fails cleanly without a holder, and every terminal is removed",
    async () => {
      const { root, socket } = labRoot();
      const fake = await FakeHerdr.start(socket, { env: { PATH: "/usr/bin:/bin" }, logDir: root, dialect: "hc" });
      fakes.push(fake);
      const hc = join(root, "hc");
      writeFileSync(hc, "#!/bin/sh\necho '{\"holders\":[]}'\n");
      chmodSync(hc, 0o755);
      const lines: string[] = [];
      const steps = await runTerminalSuite({ socket, hc, log: (l) => lines.push(l), waitMs: 5_000 });
      expect(steps.map((s) => [s.step, s.ok])).toEqual([
        ["generation", true],
        ["env and cwd", true],
        ["exit events", true],
        ["holder gone", false],
      ]);
      expect(steps[3]!.detail).toContain("named no holder");
      expect(fake.panes.size).toBe(0);
      // Every API call it made stayed inside the client's allow-list: no server.* call ever left it.
      expect(fake.calls.some((c) => c.method.startsWith("server."))).toBe(false);
    },
    { timeout: 30_000 },
  );
});
