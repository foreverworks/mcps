import type { Scope } from "../domain/scope.js";

/**
 * The server's own scope: every collection, every partition, and the administrator's calls. Only the server's
 * own work runs with it (the follower, the source migration plan, start-up), never a client's call: nothing in
 * src/mcp imports it, and a test fails if anything there does.
 */
export const SYSTEM_SCOPE: Scope = { client: "rag-server", read: { all: true }, write: { all: true }, layers: { all: true }, writeLayers: { all: true }, paths: [], admin: true };
