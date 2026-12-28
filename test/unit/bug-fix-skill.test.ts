import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reproProblems } from "../../src/lifecycle/repro.ts";
import { BUG_FIX_BODY, BUG_FIX_PLAYBOOK, BUG_FIX_SKILL_NAME, PSTACK_LICENSE_FILE } from "../../src/skills/bug-fix.ts";
import { writeStageSkills } from "../../src/skills/stages.ts";

/** pstack's bug-fix playbook as a stage skill (docs/notes/2026-12-28-reproduce-first-fix.md). */

const dir = mkdtempSync(join(tmpdir(), "fl-bug-fix-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The file at cursor/plugins 2f87c854fe3e2fcda44ca86b46ede35aad3c46b7. A new upstream version changes this on purpose. */
const UPSTREAM_SHA256 = "eef68686ea0128d36979c39ce88f5cd5c248eb4e58f1ca3229692b9902961170";

describe("the flowryn-bug-fix skill", () => {
  test("carries the playbook byte for byte", () => {
    expect(createHash("sha256").update(BUG_FIX_PLAYBOOK).digest("hex")).toBe(UPSTREAM_SHA256);
    expect(BUG_FIX_BODY.split(BUG_FIX_PLAYBOOK)).toHaveLength(2);
  });

  test("ships the MIT notice beside every SKILL.md it is written to", () => {
    const { root, claudePlugin } = writeStageSkills(dir);
    for (const at of [join(root, BUG_FIX_SKILL_NAME), join(claudePlugin, "skills", BUG_FIX_SKILL_NAME)]) {
      const notice = readFileSync(join(at, PSTACK_LICENSE_FILE), "utf8");
      expect(notice).toContain("Lauren Tan");
      expect(notice).toContain("The above copyright notice and this permission notice shall be included");
      expect(readFileSync(join(at, "SKILL.md"), "utf8")).toContain(BUG_FIX_PLAYBOOK);
    }
  });

  test("assumption: the handoff example it shows is the shape the check reads; left unfilled, its command is refused", () => {
    const example = /````markdown\n([\s\S]*?)\n````/.exec(BUG_FIX_BODY)![1]!;
    expect(reproProblems(example)).toEqual(['## Repro "Command:" is empty; write it']);
    expect(reproProblems(example.replace("<what you ran>", "bun test x"))).toEqual([]);
  });
});
