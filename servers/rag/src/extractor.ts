#!/usr/bin/env node
import { readFileSync } from "node:fs";

import { makeExtractor } from "./infra/extract.js";
import { makeExtractServer } from "./infra/extractServer.js";

/**
 * The extractor sidecar: the parsers (pdftotext, ocrmypdf, tesseract, pandoc) behind a small HTTP server, for a
 * rag server that sets RAG_EXTRACT_URL. It opens no database, reads no files of its own and holds no secret but
 * the token it checks. The only settings it reads:
 *
 *   RAG_EXTRACT_TOKEN_FILE  required: the file holding the bearer token callers present
 *   RAG_EXTRACT_PORT        required: the port to listen on
 *   RAG_EXTRACT_HOST        the address to bind, default 127.0.0.1 (0.0.0.0 inside a container)
 *   RAG_MAX_FILE_BYTES      the largest body it accepts, default 200 MiB, as for the server
 *
 * The wire is documented in infra/extractWire.ts and the README.
 */
const DEFAULT_MAX_FILE_BYTES = 200 * 1024 * 1024;

const stop = (message: string): never => {
  console.error(`rag-extractor failed to start: ${message}`);
  return process.exit(1);
};

const tokenFile = process.env["RAG_EXTRACT_TOKEN_FILE"]?.trim();
if (!tokenFile) stop("RAG_EXTRACT_TOKEN_FILE is not set: the file holding the bearer token callers present");
const token = ((): string => {
  try {
    return readFileSync(tokenFile ?? "", "utf8").trim();
  } catch (thrown) {
    return stop(`RAG_EXTRACT_TOKEN_FILE names ${tokenFile}, which cannot be read (${(thrown as NodeJS.ErrnoException).code ?? "error"})`);
  }
})();
if (token === "") stop(`RAG_EXTRACT_TOKEN_FILE names ${tokenFile}, which is empty`);

const rawPort = process.env["RAG_EXTRACT_PORT"]?.trim() ?? "";
const port = /^\d+$/u.test(rawPort) ? Number(rawPort) : NaN;
if (!Number.isInteger(port) || port > 65535) stop("RAG_EXTRACT_PORT is not set to a port number (0 to 65535)");
const host = process.env["RAG_EXTRACT_HOST"]?.trim() || "127.0.0.1";
const rawMax = Number(process.env["RAG_MAX_FILE_BYTES"]?.trim());
const maxBytes = Number.isInteger(rawMax) && rawMax > 0 ? rawMax : DEFAULT_MAX_FILE_BYTES;

const server = makeExtractServer({ extractor: makeExtractor(), token, maxBytes });
server.on("error", (error) => stop(error.message));
server.listen(port, host, () => {
  const address = server.address();
  console.error(`rag-extractor listening on ${host}:${typeof address === "object" && address !== null ? address.port : port}`);
});
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => server.close(() => process.exit(0)));
