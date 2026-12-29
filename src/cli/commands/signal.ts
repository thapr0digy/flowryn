import { errorReply, okReply, type Reply } from "../../api/envelope.ts";
import type { CliIo, VerbSpec } from "../../api/verbs.ts";
import { loadConfig } from "../../config/config.ts";
import { flowrynHome } from "../../config/paths.ts";
import { FlowrynError } from "../../api/errors.ts";
import { clearKey, signalKeyPath, writeKey, type KeyFacts } from "../../signal/key.ts";
import { notHumanReason } from "../human.ts";
import { exitCodeOf, renderReply } from "../render.ts";

/**
 * `flowryn signal key set` and `flowryn signal key clear` (docs/notes/2026-12-29-signal-s-fixable-yy.md):
 * your own terminal only, refused in an agent pane. `set` reads the key with echo off, never from argv
 * or a pipe, and writes `<state_dir>/secrets/signal-key` (0600) itself, so the key never crosses the
 * daemon's socket. The daemon notices the new key at its next upkeep pass. `signal key show` and
 * `signal fixes` are daemon reads (src/signal/verbs.ts).
 */

const KEY_WAIT_MS = 300_000;
// The terminal's control bytes are the point here.
// oxlint-disable-next-line no-control-regex
const ESCAPE_SEQUENCE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * A line typed with echo off, a chunk at a time: Enter ends it, Backspace and Ctrl-U edit it, Ctrl-C
 * or Ctrl-D cancel it, and other control bytes and escape sequences (a bracketed paste's markers)
 * are dropped. `feed` answers the line, null when cancelled, or undefined while it goes on.
 */
export class HiddenLine {
  private chars = "";

  feed(chunk: string): string | null | undefined {
    for (const char of chunk.replace(ESCAPE_SEQUENCE, "")) {
      if (char === "\r" || char === "\n") return this.chars;
      if (char === "\u0003" || char === "\u0004") return null;
      if (char === "\u007f" || char === "\b") this.chars = this.chars.slice(0, -1);
      else if (char === "\u0015") this.chars = "";
      else if (char >= " ") this.chars += char;
    }
    return undefined;
  }
}

/** Read one line from the terminal on stdin with echo off (raw mode); null when cancelled or timed out. */
async function readHiddenLine(stdin: NodeJS.ReadStream, timeoutMs: number): Promise<string | null> {
  const line = new HiddenLine();
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  try {
    return await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => finish(null), timeoutMs);
      const onData = (chunk: string) => {
        const result = line.feed(chunk);
        if (result !== undefined) finish(result);
      };
      const finish = (result: string | null) => {
        clearTimeout(timer);
        stdin.off("data", onData);
        resolve(result);
      };
      stdin.on("data", onData);
      stdin.resume();
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
  }
}

function print(io: CliIo, reply: Reply): number {
  io.stdout(renderReply(reply, { json: io.json }));
  return exitCodeOf(reply);
}

function humanOnly(io: CliIo, verb: string, needsTerminal: boolean): Reply | null {
  const reason = notHumanReason({ env: io.env, stdinIsTty: io.stdinIsTty, stdoutIsTty: io.stdoutIsTty });
  if (reason) return errorReply({ code: "human_only", message: `${verb} runs only in your own terminal: ${reason}` });
  if (needsTerminal && (!io.stdinIsTty || !io.stdoutIsTty)) return errorReply({ code: "human_only", message: `${verb} runs only in your own terminal: stdin and stdout must both be a terminal` });
  return null;
}

function stateDir(io: CliIo): string {
  return loadConfig(flowrynHome(io.env)).config.state_dir;
}

const signalKeySet: VerbSpec = {
  name: "signal key set",
  summary: "Save the Signal service-account key, typed or pasted with echo off, in your own terminal",
  positionals: [],
  flags: {},
  kind: "local",
  roles: ["human"],
  async local(_args, io) {
    const refused = humanOnly(io, "signal key set", true);
    if (refused) return print(io, refused);
    const dir = stateDir(io);
    io.stdout("Paste the Signal service-account key (sigsvc_...); it is not shown, then press Enter: ");
    const typed = await readHiddenLine(process.stdin, KEY_WAIT_MS);
    io.stdout("\n");
    if (typed === null) return print(io, errorReply({ code: "bad_args", message: "cancelled; nothing was saved" }));
    let facts: KeyFacts;
    try {
      facts = writeKey(dir, typed);
    } catch (error) {
      if (error instanceof FlowrynError) return print(io, errorReply(error.toBody()));
      throw error;
    }
    return print(io, okReply({ saved: `sigsvc_…${facts.last4}`, file: signalKeyPath(dir), mode: "0600" }, ["The daemon reads Signal with it at its next upkeep pass; flowryn signal fixes shows the read"]));
  },
};

const signalKeyClear: VerbSpec = {
  name: "signal key clear",
  summary: "Remove the Signal key file, in your own terminal; Signal is not read until a key is set again",
  positionals: [],
  flags: {},
  kind: "local",
  roles: ["human"],
  async local(_args, io) {
    const refused = humanOnly(io, "signal key clear", false);
    if (refused) return print(io, refused);
    const dir = stateDir(io);
    const cleared = clearKey(dir);
    return print(io, okReply({ cleared, file: signalKeyPath(dir) }, cleared ? ["Signal is not read until flowryn signal key set; remove [signal_fixes] url to turn the read off"] : ["There was no key file"]));
  },
};

export const SIGNAL_CLI_VERBS: VerbSpec[] = [signalKeySet, signalKeyClear];
