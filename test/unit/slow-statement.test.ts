import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, SLOW_STATEMENT_MS, slowStatementLine, tx, type Db } from "../../src/db/db.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A clock that advances `step` ms on every read, so each timed call measures exactly `step`. */
function steppingClock(step: number): () => number {
  let now = 0;
  return () => (now += step);
}

function open(step: number): { db: Db; lines: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "fw-slow-"));
  dirs.push(dir);
  const lines: string[] = [];
  const db = openDb(join(dir, "flowryn.db"), { onSlowStatement: (line) => lines.push(line), clock: steppingClock(step) });
  lines.length = 0; // the PRAGMAs openDb runs are timed too
  return { db, lines };
}

describe("slow-statement log", () => {
  test("logs a statement at or over the threshold with its SQL and param count", () => {
    const { db, lines } = open(SLOW_STATEMENT_MS);
    db.exec("CREATE TABLE t (a TEXT, b TEXT)");
    lines.length = 0;
    db.query("SELECT a FROM t WHERE a = ?1 AND b = ?2").all("x", "y");
    expect(lines).toEqual([`db: slow statement ${SLOW_STATEMENT_MS} ms, 2 params: SELECT a FROM t WHERE a = ?1 AND b = ?2`]);
  });

  test("never puts a bound parameter value in the line", () => {
    const { db, lines } = open(SLOW_STATEMENT_MS + 100);
    db.exec("CREATE TABLE t (body TEXT)");
    lines.length = 0;
    const secret = "steer body with ghp_TOKEN1234567890 and /Users/someone/private";
    db.query("INSERT INTO t (body) VALUES (?1)").run(secret);
    expect(db.query("SELECT body FROM t WHERE body = ?1").get(secret)).toEqual({ body: secret });
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toContain("1 params");
      expect(line).not.toContain("ghp_TOKEN");
      expect(line).not.toContain("/Users/someone");
    }
  });

  test("times every run method of query and prepare statements, wrapping a cached statement once", () => {
    const { db, lines } = open(SLOW_STATEMENT_MS);
    db.exec("CREATE TABLE t (a INTEGER)");
    lines.length = 0;
    db.query("INSERT INTO t (a) VALUES (?1)").run(1);
    db.query("SELECT a FROM t").get();
    db.query("SELECT a FROM t").all();
    db.query("SELECT a FROM t").values();
    db.prepare("SELECT a FROM t WHERE a > ?1").all(0);
    expect(lines).toHaveLength(5);
    // a cached statement handed out again is not wrapped twice (one line per call, not two)
    db.query("SELECT a FROM t").all();
    expect(lines).toHaveLength(6);
  });

  test("times statements run inside a transaction", () => {
    const { db, lines } = open(SLOW_STATEMENT_MS);
    db.exec("CREATE TABLE t (a INTEGER)");
    lines.length = 0;
    tx(db, () => db.query("INSERT INTO t (a) VALUES (?1)").run(1));
    expect(lines).toEqual([`db: slow statement ${SLOW_STATEMENT_MS} ms, 1 params: INSERT INTO t (a) VALUES (?1)`]);
  });

  test("a fast statement logs nothing", () => {
    const { db, lines } = open(SLOW_STATEMENT_MS - 1);
    db.exec("CREATE TABLE t (a INTEGER)");
    db.query("SELECT a FROM t").all();
    expect(lines).toEqual([]);
  });

  test("a throwing statement is still timed and its error rethrown", () => {
    const { db, lines } = open(SLOW_STATEMENT_MS);
    expect(() => db.query("SELECT nope FROM missing").all()).toThrow(/no such table/);
    expect(() => db.exec("NOT SQL")).toThrow();
    // query() prepares eagerly and throws before any statement exists; exec runs inside the timer
    expect(lines).toEqual([`db: slow statement ${SLOW_STATEMENT_MS} ms, 0 params: NOT SQL`]);
  });

  test("a throwing sink does not fail the statement", () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-slow-"));
    dirs.push(dir);
    const db = openDb(join(dir, "flowryn.db"), {
      onSlowStatement: () => {
        throw new Error("log disk full");
      },
      clock: steppingClock(SLOW_STATEMENT_MS),
    });
    db.exec("CREATE TABLE t (a INTEGER)");
    db.query("INSERT INTO t (a) VALUES (?1)").run(7);
    expect(db.query("SELECT a FROM t").get()).toEqual({ a: 7 });
  });

  test("openDb without a sink returns a plain Database (CLI and reader opens unchanged)", () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-slow-"));
    dirs.push(dir);
    const db = openDb(join(dir, "flowryn.db"));
    expect(Object.getPrototypeOf(db)).toBe(Database.prototype);
  });

  test("collapses whitespace and cuts long SQL", () => {
    expect(slowStatementLine("SELECT a\n       FROM t\n  WHERE a = ?1", 1, 612.4)).toBe("db: slow statement 612 ms, 1 params: SELECT a FROM t WHERE a = ?1");
    const long = `SELECT ${"x, ".repeat(300)}y FROM t`;
    const line = slowStatementLine(long, 0, 900);
    const sql = line.slice(line.indexOf("params: ") + "params: ".length);
    expect(sql.length).toBe(401);
    expect(sql.endsWith("…")).toBe(true);
  });
});
