import { describe, expect, test } from "bun:test";
import { plural } from "../../src/util/plural.ts";

describe("plural", () => {
  test("one takes the singular", () => {
    expect(plural(1, "stage")).toBe("1 stage");
  });

  test("zero and many add an s", () => {
    expect(plural(0, "stage")).toBe("0 stages");
    expect(plural(3, "minor finding")).toBe("3 minor findings");
  });

  test("an irregular plural is used past one", () => {
    expect(plural(1, "panel lens", "panel lenses")).toBe("1 panel lens");
    expect(plural(2, "panel lens", "panel lenses")).toBe("2 panel lenses");
  });
});
