#!/usr/bin/env node
import { packageIdentity, packageVersion, serve } from "@foreverworks/mcp-kit";

import { buildDeps } from "./composition.js";
import { POLICY } from "./mcp/policy.js";
import { liveOf } from "./mcp/live.js";
import { registerAll } from "./mcp/register.js";

const INSTRUCTIONS =
  "A shared store of markdown notes, kept in layers. Each note is one file, identified by its layer and a relative path ending in " +
  ".md, with a version number. Find notes with search or list, read one with get. To change a note, get it first and pass its version " +
  "as base_version to put, rename or archive; a stale answer carries the current note to merge into. base_version 0 creates a note. " +
  "[[links]] in a note's body name other notes of the same layer. export and import mirror a layer with a folder: import takes the " +
  "files as the truth, and running it twice changes nothing. changes says what changed since a cursor, without the text, so a client does not have to poll " +
  "the whole store. A forbidden answer means this client has no right to that layer.";

/**
 * MCP server for a shared markdown note store in Postgres. stdio by default,
 * HTTP when MCP_HTTP_PORT is set. Nothing is written to stdout: over stdio it
 * IS the protocol channel.
 */
const main = async (): Promise<void> => {
  const deps = buildDeps();
  // Bring the index entries in step with the config in the background; the first `index` call waits for it, and a failure is tried again then.
  void deps.caughtUp().catch((error: unknown) => console.error("notes: the index entries are not yet in step with the config:", error));
  await serve({
    name: "notes",
    version: packageVersion(import.meta.url),
    ...packageIdentity(import.meta.url),
    instructions: INSTRUCTIONS,
    policy: POLICY,
    register: (server) => registerAll(server, deps),
    live: liveOf(deps),
  });
};

// `mcp-notes watch ...` is a client of the feed, not the server: it shares the package's one program.
const command = process.argv[2];
if (command === "watch" || command === "help" || command === "--help" || command === "-h") {
  const { runCli } = await import("./cli.js");
  runCli(process.argv.slice(2)).then(
    // The window's timer and an open connection would keep the process alive past its answer.
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`mcp-notes: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(2);
    },
  );
} else main().catch((error: unknown) => {
  console.error("notes failed to start:", error);
  process.exit(1);
});
