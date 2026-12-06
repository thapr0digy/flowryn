import { describe, expect, test } from "bun:test";
import { failingLines, failureSignature, MAX_SIGNATURE_LINES, normaliseFailure, signatureLabel, touchesFailure } from "../../src/forge/failure-signature.ts";

/**
 * A failed check's signature (docs/notes/2026-12-05-a-red-check-uq.md): the failing lines its job log names, with
 * what differs from run to run taken out, so the same failure on two heads reads the same.
 */

const UI_LOG = [
  "2026-12-05T10:00:01.1234567Z > node tests/ui/check.mjs",
  "2026-12-05T10:00:09.0000000Z ui-check: 2 failure(s) over 40 screens:",
  "2026-12-05T10:00:09.0000001Z   /posture L13: heading overflows at 1440 (took 412ms)",
  "2026-12-05T10:00:09.0000002Z   /findings dark: contrast 3.1 < 4.5",
  "2026-12-05T10:00:09.0000003Z ##[error]Process completed with exit code 1.",
].join("\n");

describe("failing lines", () => {
  test("a ui-check block's indented lines, without timestamps or the runner's generic exit line", () => {
    expect(failingLines(UI_LOG)).toEqual(["/posture L13: heading overflows at 1440 (took 412ms)", "/findings dark: contrast 3.1 < 4.5"]);
  });

  test("each runner's failing-test line, and specific ##[error] lines", () => {
    const log = [
      "--- FAIL: TestLogin (0.02s)",
      "(fail) briefing > shows held tasks [12.30ms]",
      "  ✕ renders the chart (35 ms)",
      "not ok 3 - posts a comment",
      "FAILED tests/test_api.py::test_list - AssertionError",
      "  1) [chromium] › tests/posture.spec.ts:13:5 › posture page",
      "##[error]src/a.ts(3,1): error TS2322: Type 'x' is not assignable",
      "ok 4 - passes",
    ].join("\n");
    expect(failingLines(log)).toEqual([
      "FAIL TestLogin",
      "fail briefing > shows held tasks",
      "fail renders the chart",
      "not ok posts a comment",
      "FAILED tests/test_api.py::test_list",
      "fail tests/posture.spec.ts:13:5 › posture page",
      "error src/a.ts(3,1): error TS2322: Type 'x' is not assignable",
    ]);
  });

  test("escape sequences and control characters are stripped", () => {
    expect(failingLines("\u001b[31m(fail) red test\u001b[0m\u0007")).toEqual(["fail red test"]);
  });
});

describe("normalising", () => {
  test("ports, times, shas, uuids, temp paths, durations and line numbers read the same on every run", () => {
    expect(normaliseFailure("GET http://localhost:51234/x at 2026-12-05T10:00:00Z in /tmp/abc/run sha 3f9a2c1d took 1.5s at check.mjs:120:7 id 123e4567-e89b-12d3-a456-426614174000")).toBe(
      "GET http://localhost:<port>/x at <time> in <tmp> sha <sha> took <time> at check.mjs id <uuid>",
    );
  });

  test("plain words and numbers without a letter-digit mix are kept", () => {
    expect(normaliseFailure("/posture L13: overflow at 1440")).toBe("/posture L13: overflow at 1440");
  });
});

describe("a failure signature", () => {
  test("the same failure on two runs has one key; another check or line has another", () => {
    const again = UI_LOG.replace("412ms", "388ms").replaceAll("2026-12-05T10", "2026-12-06T11");
    const a = failureSignature("ui browser 1/8", UI_LOG)!;
    expect(failureSignature("ui browser 1/8", again)!.key).toBe(a.key);
    expect(failureSignature("ui browser 2/8", UI_LOG)!.key).not.toBe(a.key);
    expect(failureSignature("ui browser 1/8", UI_LOG.replace("L13", "L14"))!.key).not.toBe(a.key);
    expect(a.lines).toEqual(["/findings dark: contrast 3.1 < 4.5", "/posture L13: heading overflows at 1440 (took <time>)"]);
  });

  test("a log that names no failing line has no signature", () => {
    expect(failureSignature("build", "##[error]Process completed with exit code 2.\nnpm ERR! oops")).toBeNull();
  });

  test("past the line cap the rest are counted, and the key still covers every line", () => {
    const many = Array.from({ length: 30 }, (_, i) => `(fail) test ${String(i).padStart(2, "0")}`).join("\n");
    const sig = failureSignature("unit", many)!;
    expect(sig.lines).toHaveLength(MAX_SIGNATURE_LINES);
    expect(sig.lines.at(-1)).toBe("+11 more failing lines");
    expect(failureSignature("unit", `${many}\n(fail) test 30`)!.key).not.toBe(sig.key);
  });

  test("the paths its lines name decide whether a PR's diff touches it", () => {
    const sig = failureSignature("ui", "(fail) tests/posture.spec.ts > overflows")!;
    expect(sig.paths).toEqual(["tests/posture.spec.ts"]);
    expect(touchesFailure(sig, ["web/tests/posture.spec.ts"])).toBe(true);
    expect(touchesFailure(sig, ["src/other.ts"])).toBe(false);
    expect(touchesFailure(failureSignature("ui", UI_LOG)!, ["src/anything.ts"])).toBe(false);
  });

  test("its label is the check and first line, sanitised and cut", () => {
    expect(signatureLabel({ check: "ui\u0007", lines: ["/posture L13: overflow", "/findings"] })).toBe("ui : /posture L13: overflow (+1)");
  });
});
