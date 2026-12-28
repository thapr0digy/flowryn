import { describe, expect, test } from "bun:test";
import { ciWaitSteer } from "../../src/lifecycle/ci-wait.ts";
import { mergeClause } from "../../src/lifecycle/merge-main.ts";
import { policySteerText } from "../../src/upkeep/policy-follow.ts";
import { behindBaseText } from "../../src/verify/route.ts";
import type { Verification, VerifyStep } from "../../src/verify/store.ts";

// The one wording of "take the base in" (docs/notes/2026-12-28-say-merge-main-5s.md). mergeMainText and the
// conflict nudge are covered through their callers (test/unit/hold.test.ts, shared-failures, landing-queue, upkeep).
describe("mergeClause", () => {
  test("remote: fetch, merge origin/<base> with a new commit, never rebase or force-push", () => {
    expect(mergeClause("release/2")).toBe(
      "Merge origin/release/2 into your branch with a new commit (git fetch origin, then git merge origin/release/2; never rebase or force-push)",
    );
  });

  test("local: merge the local base, with no fetch or push", () => {
    const clause = mergeClause("trunk", { local: true });
    expect(clause).toBe("Merge trunk into your branch with a new commit (git merge trunk; never rebase or push)");
    expect(clause).not.toContain("origin");
  });

  test("every folded instruction says it in that one wording, keeping its own reason and next step", () => {
    const verification = { id: "v7", head_sha: "abcdef1234567890" } as Verification;
    const step = { name: "bun test" } as VerifyStep;
    const behind = behindBaseText(verification, step, "develop", "Auto-merge");
    expect(behind).toContain(`${mergeClause("develop")}, rerun the tests your change touches`);
    expect(behind).toContain("failed only because your branch is behind origin/develop");

    const ciWait = ciWaitSteer("q1", "merge-main", null, "develop");
    expect(ciWait).toContain(`${mergeClause("develop")}, run the tests, then no-mistakes rerun`);

    const policy = policySteerText(["a.toml"], "1234567890", "develop", true);
    expect(policy).toContain(`${mergeClause("develop")}, run the tests, then ship it again and deliver.`);
  });
});
