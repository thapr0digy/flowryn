import { resolve } from "node:path";
import { errorReply, okReply, type Reply } from "../../api/envelope.ts";
import { boolArg, stringArg, type CliIo, type VerbSpec } from "../../api/verbs.ts";
import { exportHome, importHome } from "../../bundle/bundle.ts";
import { flowrynHome } from "../../config/paths.ts";
import { LATEST_SCHEMA_VERSION } from "../../db/schema.ts";
import { agentIdentity } from "../human.ts";
import { exitCodeOf, renderReply } from "../render.ts";
import { ping } from "./daemon.ts";

/**
 * `flowryn export <file>` and `flowryn import <file>`: move a Flowryn home to a
 * new machine (docs/notes/2026-11-28-flowryn-export-import-by.md). Your own
 * terminal only: the bundle holds every scope's decisions and your preferences,
 * and import replaces the state database.
 */

const PRIVACY = "readable by you alone (0600); it holds your preferences and decision history; nothing was uploaded: move it yourself";

function print(io: CliIo, reply: Reply): number {
  io.stdout(renderReply(reply, { json: io.json }));
  return exitCodeOf(reply);
}

function refuseAgent(io: CliIo, verb: string): number | null {
  const identity = agentIdentity(io.env);
  if (!identity) return null;
  return print(io, errorReply({ code: "human_only", message: `${verb} runs only in your own terminal: ${identity} is set, so this is an agent pane` }));
}

const exportVerb: VerbSpec = {
  name: "export",
  summary: "Write this home (config, leader preferences, laws, backlog and to-dos, a consistent copy of flowryn.db) to one local bundle for a new machine",
  positionals: [{ name: "file", required: true, help: "the bundle to create (refused if it exists)" }],
  flags: {
    "with-data": { type: "boolean", help: "also add data_dir: reports, review pages and worktrees, often many GB" },
  },
  kind: "local",
  roles: ["human"],
  async local(args, io) {
    const refused = refuseAgent(io, "export");
    if (refused !== null) return refused;
    const result = await exportHome(flowrynHome(io.env), resolve(stringArg(args, "file")!), { withData: boolArg(args, "with-data") });
    const data: Record<string, unknown> = {
      bundle: result.bundle,
      bytes: result.bytes,
      files: result.files.join(", "),
      data_dir: result.data ?? "not included (--with-data adds it)",
      migration: result.migration,
      privacy: PRIVACY,
    };
    if (result.secretKeys.length > 0) data.warning = `config.toml is copied as is and has secret-looking keys: ${result.secretKeys.join(", ")} (values not shown)`;
    return print(io, okReply(data, ["on the new machine: flowryn import <file>, then flowryn daemon install"]));
  },
};

const importVerb: VerbSpec = {
  name: "import",
  summary: "Restore a bundle from flowryn export into this home, before its daemon first starts; whatever it replaces is kept beside it",
  positionals: [{ name: "file", required: true, help: "the bundle flowryn export wrote" }],
  flags: {
    force: { type: "boolean", help: "import over an existing state database (and, with a data directory in the bundle, a non-empty data_dir), moving them aside" },
  },
  kind: "local",
  roles: ["human"],
  async local(args, io) {
    const refused = refuseAgent(io, "import");
    if (refused !== null) return refused;
    if ((await ping(io.env)) !== null) {
      return print(io, errorReply({ code: "import_refused", message: "the daemon is running; import restores state before it starts", help: "flowryn daemon stop, then import again" }));
    }
    const result = await importHome(flowrynHome(io.env), resolve(stringArg(args, "file")!), { force: boolArg(args, "force") });
    const { manifest } = result;
    const data: Record<string, unknown> = {
      from: `flowryn ${manifest.flowryn}, exported ${manifest.created_at}`,
      imported: result.imported,
      ...(result.replaced.length > 0 ? { replaced: result.replaced } : {}),
      ...(manifest.migration < LATEST_SCHEMA_VERSION ? { migration: `${manifest.migration}; the daemon migrates it to ${LATEST_SCHEMA_VERSION} on its first start` } : {}),
      ...(result.missingPaths.length > 0 ? { missing_paths: result.missingPaths, fix: "edit config.toml before you start the daemon" } : {}),
    };
    return print(io, okReply(data, ["flowryn daemon install", "flowryn lead"]));
  },
};

export const BUNDLE_VERBS: VerbSpec[] = [exportVerb, importVerb];
