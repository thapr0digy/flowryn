import { describe, expect, test } from "bun:test";
import { runCommand } from "../../src/policy/command.ts";
import { isRecord } from "../../src/util/record.ts";
import { readShellWords, shellQuote } from "../../src/util/shell-word.ts";

/**
 * The one shell quoter (`shellQuote`) that hook commands, pane commands and
 * typed launch lines are built from, and the one object guard (`isRecord`).
 */

const AWKWARD = ["", "a b", "it's", "$HOME", "`x`", "a\nb", "~x", "*", "a;b", "'", "=ls"];

describe("shellQuote", () => {
  test("always quotes, writing a single quote as '\\''", () => {
    expect(shellQuote("")).toBe("''");
    expect(shellQuote("a b")).toBe("'a b'");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(shellQuote("$HOME")).toBe("'$HOME'");
    expect(shellQuote("`x`")).toBe("'`x`'");
    expect(shellQuote("a\nb")).toBe("'a\nb'");
    expect(shellQuote("lint")).toBe("'lint'");
  });

  test("a quote-free word reads back as one exact word", () => {
    for (const text of AWKWARD.filter((t) => !t.includes("'") && !t.includes("\n"))) {
      expect(readShellWords(shellQuote(text))).toEqual([{ text, exact: true }]);
    }
  });

  test("assumption: a quoted word reaches a real sh unchanged", async () => {
    for (const text of [...AWKWARD, "it's a \"test\" \\ $(id)"]) {
      for (const bare of [false, true]) {
        const result = await runCommand(["/bin/sh", "-c", `printf %s ${shellQuote(text, { bare })}`]);
        expect(result.code).toBe(0);
        expect(result.stdout).toBe(text);
      }
    }
  });

  test("bare leaves only words that mean themselves bare", () => {
    for (const text of ["lint", "a_b", "--model", "x=1", "50%", "a,b", "/p/q.ts", "user@host:1", "a+b"]) expect(shellQuote(text, { bare: true })).toBe(text);
    for (const text of AWKWARD) expect(shellQuote(text, { bare: true })).toBe(shellQuote(text));
    for (const c of " \t\"$`~*?[!#;&|<>(){}\\'\n") expect(shellQuote(`a${c}b`, { bare: true })).toBe(shellQuote(`a${c}b`));
  });

  test("every bare word reads back exactly", () => {
    for (const text of ["lint", "a_b", "--model", "x=1", "50%", "a,b", "/p/q.ts", "user@host:1", "a+b"]) {
      expect(readShellWords(shellQuote(text, { bare: true }))).toEqual([{ text, exact: true }]);
    }
  });
});

describe("isRecord", () => {
  test("is true for a plain object only", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord(Object.create(null))).toBe(true);
    for (const value of [null, [], "x", 1, undefined]) expect(isRecord(value)).toBe(false);
  });
});
