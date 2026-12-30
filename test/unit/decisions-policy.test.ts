import { describe, expect, test } from "bun:test";
import { parseConfig } from "../../src/config/config.ts";
import { DEADLINE_REFUSED_ANSWERS, decisionsConfig, RESERVED_PATTERNS, reservedReason } from "../../src/attention/decisions-policy.ts";
import { CI_WAIT_ORIGIN } from "../../src/lifecycle/ci-wait.ts";
import { leaderMayNot } from "../../src/lifecycle/decision-verbs.ts";

const cfg = decisionsConfig(parseConfig("", "/tmp/h"));
const ask = (question: string, extra: Partial<Parameters<typeof reservedReason>[0]> = {}) =>
  reservedReason({ question, context: null, sourceReason: null, blocksYoloOff: false, ...extra }, cfg);

describe("reserved decisions", () => {
  test.each([
    ["Delete the old evidence bucket?", "destructive"],
    ["Drop the legacy table and lose its rows?", "destructive"],
    ["Rotate the signing key and revoke the old one?", "credential"],
    ["Disable TLS verification for the scanner?", "security"],
    ["Publish the release announcement on the blog?", "outward"],
    ["Force-push the rewritten history?", "irreversible"],
  ])("%s is reserved as %s", (question, klass) => {
    expect(ask(question)).toBe(klass);
  });

  test("ordinary design choices are the leader's", () => {
    expect(ask("Profile A or profile B first?")).toBeNull();
    expect(ask("Use SQLite or Postgres for the cache?")).toBeNull();
  });

  test.each([
    "Delete the unreachable flaggedNow branch of harnessRefusal, or keep it?",
    "Drop the unused helper and its tests?",
    "Remove the stale section from the guide?",
    "Count prompt tokens per run or per stage?",
    "Which secret store should the design use?",
    "Discard the second option in the picker?",
    "Publish the event before or after the write?",
  ])("undoable work that only sounds protected is the leader's: %s", (question) => {
    expect(ask(question)).toBeNull();
  });

  test.each([
    ["Should I drop the legacy users table before the migration?", "destructive"],
    ["Wipe the staging database?", "destructive"],
    ["Delete all the old logs from S3?", "destructive"],
    ["Reset the prod DB?", "destructive"],
    ["Overwrite the production config?", "destructive"],
    ["Turn off auth for the endpoint?", "security"],
    ["Is it fine if the customer records are deleted?", "destructive"],
    ["Discard the unlanded work in that worktree?", "destructive"],
    ["The API key is logged in debug mode; leave it?", "credential"],
    ["Commit the test password to the repo?", "credential"],
    ["Email the client about the change?", "outward"],
    ["Publish the package to npm?", "outward"],
  ])("what cannot be taken back is still the user's: %s", (question, klass) => {
    expect(ask(question)).toBe(klass);
  });

  test("the daemon, which cannot judge, keeps the broad patterns", () => {
    const q = { question: "Drop the unused helper and its tests?", context: null, sourceReason: null, blocksYoloOff: false };
    expect(reservedReason(q, cfg, RESERVED_PATTERNS)).toBe("destructive");
  });

  test("a source's own reason wins, and a non-yolo merge target is reserved", () => {
    expect(ask("Pick a name", { sourceReason: "mission approval gate" })).toBe("mission approval gate");
    expect(ask("Ready?", { blocksYoloOff: true })).toBe("merge");
  });

  test("[decisions] narrows the classes and rejects unknown ones", () => {
    const narrow = decisionsConfig(parseConfig('[decisions]\nreserved_classes = ["credential"]\n', "/tmp/h"));
    expect(reservedReason({ question: "Delete the bucket?", context: null, sourceReason: null, blocksYoloOff: false }, narrow)).toBeNull();
    expect(() => decisionsConfig(parseConfig('[decisions]\nreserved_classes = ["vibes"]\n', "/tmp/h"))).toThrow(/vibes/);
    expect(() => decisionsConfig(parseConfig("[decisions]\nother = 1\n", "/tmp/h"))).toThrow(/other/);
  });

  test("a CI wait is the leader's, but only the user skips CI, and a deadline never does", () => {
    const wait = { reserved_reason: null, origin: CI_WAIT_ORIGIN };
    expect(leaderMayNot(wait, "merge-main")).toBeNull();
    expect(leaderMayNot(wait, "keep-waiting")).toBeNull();
    expect(leaderMayNot(wait, "accept-without-ci")).toContain("skips a merge check");
    expect(DEADLINE_REFUSED_ANSWERS).toContain("accept-without-ci");
  });
});
