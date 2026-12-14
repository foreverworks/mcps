import { isLegacyRequest } from "@modelcontextprotocol/server";

import { hostAccepted, type AllowedHost, type PublicHost } from "./public.js";

/**
 * The checks every request to the one route passes, and the answers it gets
 * when it fails one, as data and functions with no runtime in them. The Node
 * listener (serve.ts) and the Worker (worker.ts) both ask these, in the same
 * order, so a client sees the same status, headers and body from either:
 *
 *   1. who is calling (the door: a token, an OAuth subject, or a public
 *      caller's address, serve/public.ts), which also picks its rate bucket;
 *   2. the Host header (421);
 *   3. the path (404);
 *   4. the method, POST only (405);
 *   5. the caller's rate (429, with Retry-After);
 *   6. the body: not larger than the limit (413), and JSON (400);
 *   7. then the request is served, in the protocol generation its body
 *      names, within the time limit (504).
 *
 * Only reading a body and writing an answer differ between the two runtimes.
 */

/** Where the one HTTP route lives unless MCP_HTTP_PATH says otherwise. Anything else is a 404. */
export const MCP_PATH = "/mcp";

/**
 * MCP_HTTP_PATH: the one path the HTTP listener answers POST on, for a proxy
 * that gives each server its own path on one host (`/bnr`, `/ecb`). It starts
 * with a slash and has no trailing one, no query, fragment or `%` escape (a
 * proxy and this server could decode it differently), and no `.` or `..`
 * segment, which a proxy would resolve. A value that is none of that
 * is a process that must not start, since a server on the wrong path would
 * answer nothing a client asks.
 */
export const mcpPathFrom = (env: NodeJS.ProcessEnv): string => {
  const raw = env["MCP_HTTP_PATH"];
  if (raw === undefined || raw.trim() === "") return MCP_PATH;
  const path = raw.trim();
  const segments = path.split("/").slice(1);
  if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@/-]*$/.test(path) || path === "/" || path.endsWith("/") || segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`MCP_HTTP_PATH "${raw}" is not a path: write one that starts with a slash and has no trailing one, such as /bnr (the default is ${MCP_PATH})`);
  }
  return path;
};

/**
 * The path of a request target, or undefined when it is not one a URL parser
 * takes (`//` is the best known): that request is for no route. A Worker's
 * request carries a whole URL, which parses the same way.
 */
export const pathnameOf = (target: string | undefined): string | undefined => {
  try {
    return new URL(target ?? "/", "http://localhost").pathname;
  } catch {
    return undefined;
  }
};

/** A plain-text refusal: its status, its one line, and any header it must carry. */
export type Refused = { readonly status: number; readonly message: string; readonly headers?: Readonly<Record<string, string>> };

/** The headers of every plain-text answer, before a refusal's own. */
export const PLAIN_TEXT: Readonly<Record<string, string>> = { "content-type": "text/plain; charset=utf-8" };

/** The body of a plain-text answer: the line and a newline. */
export const plainBody = (message: string): string => `${message}\n`;

export const WRONG_HOST: Refused = { status: 421, message: "wrong host" };
export const NOT_FOUND: Refused = { status: 404, message: "not found" };
// Also a CORS preflight, answered with no CORS headers: ChatGPT and Claude call from their servers, never from a page.
export const POST_ONLY: Refused = { status: 405, message: "stateless server: POST only" };
export const INTERNAL_ERROR: Refused = { status: 500, message: "internal error" };

/** Step 2: the Host header, against the bound port's loopback names (none when `bound` is undefined), the public names and the allowed ones (serve/public.ts). */
export const hostRefusal = (header: string | undefined, bound: number | undefined, publicHosts: readonly PublicHost[], allowedHosts: readonly AllowedHost[]): Refused | undefined =>
  // A DNS-rebinding page cannot present a token anyway; this refuses a stray Host too, and on a public server it is the only check.
  hostAccepted(header, bound, publicHosts, allowedHosts) ? undefined : WRONG_HOST;

/** Steps 3 and 4: the one route, and POST on it. */
export const routeRefusal = (target: string | undefined, method: string | undefined, path: string): Refused | undefined => {
  if (pathnameOf(target) !== path) return NOT_FOUND;
  return method === "POST" ? undefined : POST_ONLY;
};

/** Step 5's refusal: the bucket is empty, and says when a token is back. */
export const tooManyRequests = (retryAfterSec: number): Refused => ({ status: 429, message: "too many requests", headers: { "retry-after": String(retryAfterSec) } });

/** A stream or long poll over a cap (`Live.limits`): the client is told to try again when one of its own has ended. */
export const tooManyStreams = (retryAfterSec: number): Refused => ({ status: 429, message: "too many open streams", headers: { "retry-after": String(retryAfterSec) } });

/** Step 6, before a byte is read: a body whose declared length is over the limit. */
export const declaredTooLarge = (contentLength: string | null | undefined, maxBytes: number): boolean => Number(contentLength ?? "0") > maxBytes;

/** Step 6's refusals: too large (413), or hung up on, broken or not JSON (400). */
export const bodyRefusal = (status: 400 | 413, maxBytes: number): Refused => ({ status, message: status === 413 ? `body larger than ${maxBytes} bytes` : "not JSON" });

// Keeps a leading byte order mark, as Node's Buffer#toString does, so a body that starts with one is not JSON on either runtime.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** Step 6: the body as JSON, or a 400. */
export const parseJsonBody = (bytes: Uint8Array): { readonly ok: true; readonly body: unknown } | { readonly ok: false; readonly status: 400 } => {
  try {
    return { ok: true, body: JSON.parse(utf8.decode(bytes)) as unknown };
  } catch {
    return { ok: false, status: 400 };
  }
};

/** Step 7's refusal: no answer within the limit (MCP_HTTP_TIMEOUT_MS). */
export const noAnswerWithin = (timeoutMs: number): Refused => ({ status: 504, message: `no answer within ${timeoutMs} ms` });

/**
 * Whether a request asks to hear how a call is going: a tools/call carrying a
 * progressToken. Such a request is answered as a stream (SSE), the only way
 * the notifications reach the client before the result; every other request
 * gets one JSON response, since the transport drops notifications in that mode.
 */
export const asksProgress = (body: unknown): boolean =>
  (Array.isArray(body) ? body : [body]).some((message) => {
    const m = message as { readonly method?: unknown; readonly params?: { readonly _meta?: { readonly progressToken?: unknown } } } | null;
    return m?.method === "tools/call" && m.params?._meta?.progressToken !== undefined;
  });

/**
 * Step 7's choice: a request carrying 2026-07-28's `_meta` goes to the SDK's
 * handler for that revision (`modern`); everything else is 2025-11-25 and
 * earlier (`legacy`), answered by a stateless transport with JSON, or with a
 * stream for a call that asks for progress (`json: false`).
 */
export type Dispatch = { readonly era: "modern" } | { readonly era: "legacy"; readonly json: boolean };

export const dispatchOf = async (request: Request, body: unknown): Promise<Dispatch> =>
  (await isLegacyRequest(request, body)) ? { era: "legacy", json: !asksProgress(body) } : { era: "modern" };
