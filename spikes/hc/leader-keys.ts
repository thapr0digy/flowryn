/**
 * x08's driver: Flowryn's own leader-keys path (typeWhenSafe, src/leader/rewake.ts) against a terminal in a
 * scratch core, through the real HcClient with that terminal as the one leader address. Prints one JSON line.
 *
 *   bun spikes/hc/leader-keys.ts <socket> <address> <leader-pid> <line>   -> typeWhenSafe's outcome
 *   bun spikes/hc/leader-keys.ts <socket> <address> --send-if <state> <line> -> terminal.send with `if: <state>`
 *
 * Run only from spikes/hc/x08-leader-keys.sh, which points it at a fl-lab-hc-* core.
 */
// fresh.ts first: loaded alone, rewake.ts reaches fresh.ts through its imports before HolderTick exists.
import "../../src/leader/fresh.ts";
import { typeWhenSafe } from "../../src/leader/rewake.ts";
import type { LeaderSessionRow } from "../../src/lease/lease.ts";
import { HcClient, HcError } from "../../src/runtime/hc/client.ts";
import { HcRuntime } from "../../src/runtime/hc/runtime.ts";
import { hcLeaderPane } from "../../src/runtime/terminal.ts";

const [socket, address, third, ...rest] = process.argv.slice(2);
if (!socket || !address || !third || !socket.includes("fl-lab-hc-")) {
  process.stderr.write("usage: leader-keys.ts <fl-lab-hc-* socket> <address> <leader-pid | --send-if <state>> <line>\n");
  process.exit(2);
}
const client = new HcClient(socket, { leaders: () => new Set([address]) });

async function main(): Promise<unknown> {
  if (third === "--send-if") {
    const [state, line] = rest;
    try {
      await client.call("terminal.send", { terminal: address, text: line, if: state });
      return { sent: true };
    } catch (error) {
      if (error instanceof HcError) return { sent: false, code: error.code, message: error.message };
      throw error;
    }
  }
  const session = { harness: "claude", pane_id: hcLeaderPane(address), proc_pid: Number(third) } as LeaderSessionRow;
  return typeWhenSafe(new HcRuntime(client), session, () => rest[0] ?? "");
}

process.stdout.write(JSON.stringify(await main()) + "\n");
