import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import type { Extractor } from "../app/ports.js";
import { asAppError, type AppError } from "../domain/errors.js";
import { HEADER, parseKind, statusOf } from "./extractWire.js";

export type ExtractServerOptions = {
  readonly extractor: Extractor;
  /** The bearer token every call but /healthz must present. */
  readonly token: string;
  /** Bodies over this are refused with 413, before they are read when the length is declared. */
  readonly maxBytes: number;
};

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();

const authorised = (request: IncomingMessage, token: string): boolean => {
  const header = request.headers.authorization ?? "";
  const presented = /^Bearer (.+)$/u.exec(header)?.[1] ?? "";
  // Compared as digests, so the lengths are equal and the comparison takes the same time whatever was presented.
  return timingSafeEqual(digest(presented), digest(token)) && presented !== "";
};

const send = (response: ServerResponse, status: number, body: unknown, close = false): void => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  response.writeHead(status, { "content-type": typeof body === "string" ? "text/plain" : "application/json", "content-length": Buffer.byteLength(text), ...(close ? { connection: "close" } : {}) });
  response.end(text);
};

const sendError = (response: ServerResponse, status: number, error: AppError, close = false): void => send(response, status, { error }, close);

/** The body, or undefined once it passed `maxBytes` (the request is then cut off). */
const readBody = (request: IncomingMessage, maxBytes: number): Promise<Buffer | undefined> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        chunks.length = 0;
        resolve(undefined);
        request.pause();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });

/**
 * The extractor sidecar's HTTP server (the wire is documented in extractWire.ts). It holds the parsers and nothing
 * else: no database, no file roots, no secret but the token it checks. Not listening until the caller says where.
 */
export const makeExtractServer = ({ extractor, token, maxBytes }: ExtractServerOptions): Server => {
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = (request.url ?? "").split("?")[0];
    if (request.method === "GET" && path === "/healthz") return send(response, 200, "ok");
    if (path !== "/extract" && path !== "/tools") return sendError(response, 404, { kind: "not_found", message: `no such route: ${path}` }, true);
    if (!authorised(request, token)) return sendError(response, 401, { kind: "config", variable: "RAG_EXTRACT_TOKEN_FILE", message: "missing or wrong bearer token" }, true);
    if (path === "/tools") return request.method === "GET" ? send(response, 200, await extractor.tools()) : sendError(response, 405, { kind: "input", message: "GET /tools" }, true);
    if (request.method !== "POST") return sendError(response, 405, { kind: "input", message: "POST /extract" }, true);

    const declared = Number(request.headers["content-length"]);
    const tooBig = (): void => sendError(response, 413, { kind: "input", message: `the file is over the extractor's limit of ${maxBytes} bytes (RAG_MAX_FILE_BYTES)` }, true);
    if (Number.isFinite(declared) && declared > maxBytes) return tooBig();
    const kind = parseKind(request.headers[HEADER.kind] as string | undefined);
    const rawName = request.headers[HEADER.name] as string | undefined;
    const language = request.headers[HEADER.language] as string | undefined;
    const ocr = request.headers[HEADER.ocr] as string | undefined;
    let name: string | undefined;
    try {
      name = rawName === undefined ? undefined : decodeURIComponent(rawName);
    } catch {
      name = undefined;
    }
    if (kind === undefined || name === undefined || name === "" || language === undefined || language === "" || (ocr !== "true" && ocr !== "false"))
      return sendError(response, 400, { kind: "input", message: `POST /extract needs the headers ${HEADER.name}, ${HEADER.kind} (a Kind as JSON), ${HEADER.language} and ${HEADER.ocr} (true or false)` }, true);

    const bytes = await readBody(request, maxBytes);
    if (bytes === undefined) return tooBig();
    const extracted = await extractor.extract({ name, bytes, kind }, { language, ocr: ocr === "true" });
    send(response, 200, extracted);
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((thrown: unknown) => {
      const known = asAppError(thrown);
      const error: AppError = known ?? { kind: "extract", tool: "extractor", message: thrown instanceof Error ? thrown.message : String(thrown) };
      if (!response.headersSent) sendError(response, statusOf(error), error);
      else response.destroy();
    });
  });
  // A scan of tens of MB over a slow link must not be cut off by Node's default five minutes; the token is checked before the body is read.
  server.requestTimeout = 0;
  return server;
};
