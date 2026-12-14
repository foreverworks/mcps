#!/usr/bin/env node
import { packageIdentity, packageVersion, serve } from "@foreverworks/mcp-kit";

import { buildDeps } from "./composition.js";
import { loadRights } from "./infra/rights.js";
import { describeFailure } from "./domain/errors.js";
import { POLICY } from "./mcp/policy.js";
import { registerAll } from "./mcp/register.js";

const INSTRUCTIONS =
  "Retrieval over your own documents, all on your machine. create_collection, then index_path a file or folder; search answers a " +
  "question with passages and their sources, and expand and read_document give the context around them. Indexing again redoes only " +
  "what changed. Start with health when anything fails.";

/**
 * MCP server for retrieval-augmented generation over local files: an index in
 * Postgres (pgvector, full text), text-embeddings-inference endpoints for
 * embeddings and reranking, and the usual extractors for text. stdio by
 * default, HTTP when MCP_HTTP_PORT is set. Nothing is written to stdout: over
 * stdio it IS the protocol channel.
 */
const main = async (): Promise<void> => {
  // Read and checked before anything serves: a rights file that cannot be used stops the server, naming what is wrong.
  const rights = await loadRights(process.env);
  const deps = buildDeps(process.env, { rights });
  await serve({ name: "rag", version: packageVersion(import.meta.url), ...packageIdentity(import.meta.url), instructions: INSTRUCTIONS, policy: POLICY, register: (server) => registerAll(server, deps) });
  // Collections made before source kinds get theirs first, so the follower writes only to collections that have one.
  const { follower, migration } = deps;
  if (migration !== undefined) await migration.run();
  // Started once the server is serving, so the egress guard is in force for the notes server's host too.
  if (follower !== undefined) {
    follower.start();
    for (const signal of ["SIGTERM", "SIGINT"] as const)
      process.once(signal, () => {
        migration?.stop();
        void follower.stop().finally(() => process.exit(0));
      });
  }
};

main().catch((error: unknown) => {
  console.error("rag failed to start:", describeFailure(error));
  process.exit(1);
});
