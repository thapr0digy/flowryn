import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonObject, lineRequest, MAX_LINE, type LineVerdict } from "../../src/runtime/line-request.ts";
import { TerminalError } from "../../src/runtime/terminal.ts";

const dirs: string[] = [];
const servers: net.Server[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fw-lr-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

class PeerError extends TerminalError {}

/** A Unix socket whose connections hand each received request line to `onLine`. */
async function peer(onLine: (line: string, conn: net.Socket) => void, onConnect: (conn: net.Socket) => void = () => {}): Promise<string> {
  const path = join(tempDir(), "p.sock");
  const server = net.createServer((conn) => {
    conn.setEncoding("utf8");
    conn.on("error", () => {});
    onConnect(conn);
    let buffer = "";
    conn.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        onLine(buffer.slice(0, newline), conn);
        buffer = buffer.slice(newline + 1);
      }
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(path, () => done()));
  return path;
}

function request(path: string, accept: (line: string) => LineVerdict<PeerError>, timeoutMs = 2_000) {
  return lineRequest(path, { id: 1, method: "m.go" }, { method: "m.go", label: "Peer", timeoutMs, makeError: (code, message) => new PeerError(code, message), accept });
}

const objectResult = (line: string): LineVerdict<PeerError> => {
  const message = jsonObject(line);
  return message ? { result: message } : { error: new PeerError("protocol", "not an object") };
};

describe("lineRequest", () => {
  test("writes the frame as one JSON line and resolves accept's result", async () => {
    const seen: string[] = [];
    const path = await peer((line, conn) => {
      seen.push(line);
      conn.write(JSON.stringify({ ok: true }) + "\n");
    });
    expect(await request(path, objectResult)).toEqual({ ok: true });
    expect(seen).toEqual([JSON.stringify({ id: 1, method: "m.go" })]);
  });

  test("accept returning null reads on, across lines split over chunks", async () => {
    const path = await peer((_line, conn) => {
      conn.write('{"note":1}\n{"ans');
      setTimeout(() => conn.write('wer":2}\n'), 30);
    });
    const lines: string[] = [];
    const result = await request(path, (line) => {
      lines.push(line);
      const message = jsonObject(line);
      return message && "answer" in message ? { result: message } : null;
    });
    expect(result).toEqual({ answer: 2 });
    expect(lines).toEqual(['{"note":1}', '{"answer":2}']);
  });

  test("accept's error rejects as returned", async () => {
    const path = await peer((_line, conn) => conn.write("{}\n"));
    const mine = new PeerError("not_found", "no such thing");
    expect(await request(path, () => ({ error: mine })).catch((e: unknown) => e)).toBe(mine);
  });

  test("no answer within the deadline is timeout, made by makeError", async () => {
    const path = await peer(() => {});
    const error = await request(path, objectResult, 150).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PeerError);
    expect(error).toMatchObject({ code: "timeout", message: "Peer m.go did not answer within 150 ms" });
  });

  test("a reply over the cap is protocol", async () => {
    const path = await peer((_line, conn) => conn.write("x".repeat(MAX_LINE + 1)));
    await expect(request(path, objectResult, 10_000)).rejects.toMatchObject({ code: "protocol", message: "Peer m.go reply is too large" });
  });

  test("a missing socket is unreachable; a peer that closes after connect is protocol", async () => {
    await expect(request(join(tempDir(), "absent.sock"), objectResult)).rejects.toMatchObject({ code: "unreachable" });
    const path = await peer(() => {}, (conn) => conn.end());
    await expect(request(path, objectResult)).rejects.toMatchObject({ code: "protocol", message: "Peer closed the connection during m.go" });
  });
});

describe("jsonObject", () => {
  test("accepts only a JSON object", () => {
    expect(jsonObject('{"a":1}')).toEqual({ a: 1 });
    for (const line of ["null", "[1]", "3", '"s"', "{bad"]) expect(jsonObject(line)).toBeNull();
  });
});
