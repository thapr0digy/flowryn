import { describe, expect, test } from "bun:test";
import { isAtOrUnder, isUnder } from "../../src/runtime/paths.ts";

describe("isUnder", () => {
  test("a path inside the root, at any depth", () => {
    expect(isUnder("/a/b", "/a")).toBe(true);
    expect(isUnder("/a/b/c", "/a")).toBe(true);
  });

  test("the root itself is not under it", () => {
    expect(isUnder("/a", "/a")).toBe(false);
  });

  test("a sibling sharing the root's spelling as a prefix is not under it", () => {
    expect(isUnder("/ab", "/a")).toBe(false);
    expect(isUnder("/a-b/c", "/a")).toBe(false);
  });

  test("a root with a trailing separator reads as the same directory", () => {
    expect(isUnder("/a/b", "/a/")).toBe(true);
    expect(isUnder("/ab", "/a/")).toBe(false);
  });

  test("everything absolute but / itself is under /", () => {
    expect(isUnder("/a", "/")).toBe(true);
    expect(isUnder("/", "/")).toBe(false);
  });

  test("argument order matters: the parent is not under its child", () => {
    expect(isUnder("/a", "/a/b")).toBe(false);
  });
});

describe("isAtOrUnder", () => {
  test("the root itself counts, then whatever isUnder counts", () => {
    expect(isAtOrUnder("/a", "/a")).toBe(true);
    expect(isAtOrUnder("/a/b", "/a")).toBe(true);
    expect(isAtOrUnder("/ab", "/a")).toBe(false);
    expect(isAtOrUnder("/", "/")).toBe(true);
    expect(isAtOrUnder("/a", "/a/b")).toBe(false);
  });
});
