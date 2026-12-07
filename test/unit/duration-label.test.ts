import { describe, expect, test } from "bun:test";
import { ageLabel, durationLabel } from "../../src/util/age.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

describe("durationLabel", () => {
  test("seconds below 90 s, minutes from 90 s", () => {
    expect(durationLabel(89 * SECOND)).toBe("89s");
    expect(durationLabel(90 * SECOND)).toBe("2m");
  });

  test("minutes below 90 min, hours from 90 min", () => {
    expect(durationLabel(89 * MINUTE)).toBe("89m");
    expect(durationLabel(90 * MINUTE)).toBe("2h");
  });

  test("hours below 48 h, days from 48 h", () => {
    expect(durationLabel(47 * HOUR)).toBe("47h");
    expect(durationLabel(48 * HOUR)).toBe("2d");
    expect(durationLabel(72 * HOUR)).toBe("3d");
  });

  test("a negative span reads as 0s", () => {
    expect(durationLabel(-5 * SECOND)).toBe("0s");
  });

  test("ageLabel is the span from since to now", () => {
    expect(ageLabel(72 * HOUR, 0)).toBe("3d");
  });
});
