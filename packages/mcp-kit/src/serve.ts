import { timingSafeEqual } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { type NodeIncomingMessageLike, NodeStreamableHTTPServerTransport, toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";
import { type AuthInfo, bearerAuthChallengeResponse, type OAuthTokenVerifier, verifyBearerToken } from "@modelcontextprotocol/server";
import { serveStdio as serveStdioEntry } from "@modelcontextprotocol/server/stdio";

import { describeSettings, type GuardSettings, guardSettingsFrom, hasClientCeiling } from "./serve/confirm.js";
import { guardEgress, installKeepAlive } from "./serve/egress.js";
import { describeFiles, type FileEndpoints, fileRouteOf, FILES_VARIABLES, filesFrom, heldMaxAgeMinOf } from "./serve/files.js";
import { serveFile } from "./serve/filesServe.js";
import { startSweeping } from "./serve/filesSweep.js";
import {
  bodyRefusal,
  declaredTooLarge,
  dispatchOf,
  hostRefusal,
  INTERNAL_ERROR,
  mcpPathFrom,
  noAnswerWithin,
  parseJsonBody,
  pathnameOf,
  PLAIN_TEXT,
  plainBody,
  type Refused,
  routeRefusal,
  tooManyRequests,
  tooManyStreams,
} from "./serve/gate.js";
import { checkRoutes, isListenRequest, makeOpenCalls, makeUpdateBus, routeFor, runRoute } from "./serve/live.js";
import { makeOwnFiles, type OwnFiles } from "./serve/ownFiles.js";
import { requestContext } from "./serve/guard.js";
import { type CallerIdentity, makeVerifier, metadataPathsFor, type OAuthResource, oauthResourceFrom, resourceHostOf, resourceMetadataOf, resourceMetadataUrlFor } from "./serve/oauthResource.js";
import { limitsFrom, makeAdmission, sharedRateFrom, type Limits } from "./serve/limits.js";
import { allowedHostsFrom, allowedHostText, bindHostFrom, isLoopbackAddress, LOOPBACK_ADDRESS, urlHost } from "./serve/bind.js";
import { type AllowedHost, checkSharedRate, describePublic, publicCallerOf, publicDoorFrom, type PublicDoorSettings, type PublicHost, type SharedRange, TOKEN_VARIABLES } from "./serve/public.js";
import { checkApprovalsTime, checkPolicy, checkPublicServer, fresh, modernHandler, type Runtime, runtimeOf, type ServeOptions } from "./serve/runtime.js";
import { isUnmetered, type UnmeteredDigest } from "./serve/unmetered.js";
import { shareClientRoots, shareRootsOf } from "./clientRoots.js";

/**
 * One entry point, two transports.
 *
 * stdio is the default: a session spawns the server and owns it. HTTP is the
 * same server run once on one machine, as a service every client session connects to.
 * What a server registers does not change with the transport; only how it is
 * reached, and, over HTTP, who may reach it and how often: a client with a
 * bearer token, a person an OAuth authorization server signed in
 * (serve/oauthResource.ts), or, for a server that only reads public data,
 * anyone (serve/public.ts).
 */

/** How long a request may take to arrive: Node's request timeout, and with an inbox on the limit of the one route's body. */
const REQUEST_TIMEOUT_MS = 30_000;

export { asksProgress, MCP_PATH, mcpPathFrom, pathnameOf } from "./serve/gate.js";
export { checkPolicy, type ServeOptions } from "./serve/runtime.js";

/** Where the tokens come from: a directory of `token-<client>` files, or one file for one client. */
export type ClientTokenFiles =
  | { readonly kind: "dir"; readonly dir: string }
  | { readonly kind: "file"; readonly file: string; readonly client: string };

/**
 * Where an HTTP listener binds and which Host names it answers besides the
 * loopback ones, from MCP_HTTP_HOST and MCP_HTTP_ALLOWED_HOSTS. A key is absent
 * when its variable is unset: 127.0.0.1, and the loopback Host names only.
 */
export type Where = { readonly host?: string; readonly allowedHosts?: readonly AllowedHost[] };

/** The path the one route answers on (MCP_HTTP_PATH, default `/mcp`). */
export type Route = { readonly path: string };

/** The file endpoints a server turns on, from MCP_HTTP_FILES_OUTBOX and MCP_HTTP_FILES_INBOX (serve/files.ts). The key is absent when neither is set. */
export type Files = { readonly files?: FileEndpoints };

export type Listen =
  | { readonly kind: "stdio" }
  | ({ readonly kind: "http"; readonly port: number; readonly tokens: ClientTokenFiles } & Where & Route & Files)
  /** Anyone may call, with no sign-in, through a proxy that forwards these hosts; callers told apart by `clientIpHeader`, else the connection. */
  | ({
      readonly kind: "public";
      readonly port: number;
      readonly hosts: readonly PublicHost[];
      readonly clientIpHeader?: string;
      /** Ranges whose callers count together, at MCP_HTTP_SHARED_RATE (serve/public.ts, SharedRange). */
      readonly sharedRanges?: readonly SharedRange[];
      /** The digests of the tokens that skip the rate limit (serve/unmetered.ts). */
      readonly unmetered?: readonly UnmeteredDigest[];
    } & Where & Route)
  /** Whoever the authorization server of MCP_HTTP_OAUTH_ISSUER signs in, with a token issued for this server (serve/oauthResource.ts). */
  | ({ readonly kind: "oauth"; readonly port: number; readonly oauth: OAuthResource } & Where & Route);

/**
 * The transport, read from the environment: MCP_HTTP_PORT switches to HTTP, and
 * then who may call is mandatory. Either MCP_HTTP_TOKENS_DIR (one
 * `token-<client>` file per client, as systemd's credentials directory holds
 * them) or MCP_HTTP_TOKEN_FILE (one token, for the client
 * MCP_HTTP_TOKEN_CLIENT, default `default`); or MCP_HTTP_PUBLIC_HOSTS, the
 * public names a proxy forwards, for a server anyone may call
 * (serve/public.ts), with MCP_HTTP_CLIENT_IP_HEADER naming the header that
 * carries each caller's address and MCP_HTTP_SHARED_EGRESS the ranges a
 * platform calls from for all its users (counted together, at
 * MCP_HTTP_SHARED_RATE). Tokens and public hosts together are a
 * contradiction, and so are public hosts and file roots: with no sign-in,
 * anyone could read the files there through a tool that takes a path. The same
 * goes for the file endpoints (MCP_HTTP_FILES_OUTBOX, MCP_HTTP_FILES_INBOX),
 * which exist only behind tokens.
 *
 * Or MCP_HTTP_OAUTH_ISSUER and MCP_HTTP_OAUTH_RESOURCE: sign-in through an
 * OAuth authorization server, for clients such as Claude's and ChatGPT's
 * connectors, which reach a server from their own cloud and sign people in
 * (serve/oauthResource.ts). It excludes the other two the same way, and the
 * file endpoints, whose downloads are keyed to a token's client.
 *
 * The listener binds 127.0.0.1 and answers the loopback Host names only, until
 * MCP_HTTP_HOST names another address to bind and MCP_HTTP_ALLOWED_HOSTS the
 * Host names clients reach it by (serve/bind.ts), for a server in a container.
 * An address other than a loopback one needs the allowed hosts (or the public
 * hosts): the Host check is what stops a DNS-rebinding page, and with the
 * listener open to a network it must name who the listener is for.
 *
 * A plain throw, not a tagged failure: this is a process that must not start.
 */
export const listenFrom = (env: NodeJS.ProcessEnv): Listen => {
  const port = env["MCP_HTTP_PORT"]?.trim();
  const publicHosts = env["MCP_HTTP_PUBLIC_HOSTS"]?.trim();
  const oauth = oauthResourceFrom(env);
  if (!port) {
    if (oauth !== undefined) throw new Error("MCP_HTTP_OAUTH_ISSUER is set without MCP_HTTP_PORT: OAuth sign-in is for an HTTP listener (over stdio the client that spawned the server is the caller)");
    if (publicHosts) throw new Error("MCP_HTTP_PUBLIC_HOSTS is set without MCP_HTTP_PORT: there is no HTTP listener to make public");
    for (const name of ["MCP_HTTP_HOST", "MCP_HTTP_ALLOWED_HOSTS", "MCP_HTTP_PATH", "MCP_HTTP_UNMETERED_TOKEN_SHA256", ...FILES_VARIABLES]) {
      if (env[name]?.trim()) throw new Error(`${name} is set without MCP_HTTP_PORT: there is no HTTP listener for it to configure`);
    }
    return { kind: "stdio" };
  }
  const parsed = Number(port);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`MCP_HTTP_PORT "${port}" is not a port`);
  }
  const where = { ...whereFrom(env, Boolean(publicHosts) || oauth !== undefined), path: mcpPathFrom(env) };
  const ipHeader = env["MCP_HTTP_CLIENT_IP_HEADER"]?.trim();
  const sharedEgress = env["MCP_HTTP_SHARED_EGRESS"]?.trim();
  checkSharedRate(env);
  const tokenSettings = TOKEN_VARIABLES.filter((name) => env[name]?.trim());
  if (oauth !== undefined) {
    const others = [...(publicHosts ? ["MCP_HTTP_PUBLIC_HOSTS"] : []), ...tokenSettings];
    if (others.length > 0) throw new Error(`MCP_HTTP_OAUTH_ISSUER and ${others.join(" and ")} are both set: a server signs callers in one way`);
    if (ipHeader) throw new Error("MCP_HTTP_CLIENT_IP_HEADER is set with MCP_HTTP_OAUTH_ISSUER: a signed-in caller is told apart by its token's subject");
    if (sharedEgress) throw new Error("MCP_HTTP_SHARED_EGRESS is set with MCP_HTTP_OAUTH_ISSUER: a signed-in caller counts under its own subject, wherever it calls from");
    const fileSettings = FILES_VARIABLES.filter((name) => env[name]?.trim());
    if (fileSettings.length > 0) throw new Error(`MCP_HTTP_OAUTH_ISSUER and ${fileSettings.join(" and ")} are both set: the file endpoints sign in with the static tokens only`);
    if (env["MCP_HTTP_UNMETERED_TOKEN_SHA256"]?.trim()) throw new Error("MCP_HTTP_UNMETERED_TOKEN_SHA256 is set with MCP_HTTP_OAUTH_ISSUER: unmetered tokens are for a public server, whose callers have no sign-in");
    return { kind: "oauth", port: parsed, oauth, ...where };
  }
  if (publicHosts) return { kind: "public", port: parsed, ...publicDoorFrom(env, publicHosts), ...where };
  if (ipHeader) throw new Error("MCP_HTTP_CLIENT_IP_HEADER is set without MCP_HTTP_PUBLIC_HOSTS: a caller with a token is told apart by its token");
  if (sharedEgress) throw new Error("MCP_HTTP_SHARED_EGRESS is set without MCP_HTTP_PUBLIC_HOSTS: a caller with a token counts under its token, wherever it calls from");
  if (env["MCP_HTTP_UNMETERED_TOKEN_SHA256"]?.trim()) throw new Error("MCP_HTTP_UNMETERED_TOKEN_SHA256 is set without MCP_HTTP_PUBLIC_HOSTS: unmetered tokens are for a public server, whose callers have no sign-in");
  const files = filesFrom(env);
  const dir = env["MCP_HTTP_TOKENS_DIR"]?.trim();
  if (dir) return { kind: "http", port: parsed, tokens: { kind: "dir", dir }, ...where, ...(files === undefined ? {} : { files }) };
  const file = env["MCP_HTTP_TOKEN_FILE"]?.trim();
  if (file) {
    return { kind: "http", port: parsed, tokens: { kind: "file", file, client: env["MCP_HTTP_TOKEN_CLIENT"]?.trim() || "default" }, ...where, ...(files === undefined ? {} : { files }) };
  }
  throw new Error(
    "MCP_HTTP_PORT is set without MCP_HTTP_TOKENS_DIR or MCP_HTTP_TOKEN_FILE: the server would answer anyone on this machine " +
      "(MCP_HTTP_PUBLIC_HOSTS serves one whose tools only read, to anyone, on purpose)",
  );
};

/**
 * MCP_HTTP_HOST and MCP_HTTP_ALLOWED_HOSTS. A bind address that is not a
 * loopback one is refused without the Host names clients reach it by, unless
 * the server is public, where the proxy's host names do that.
 */
const whereFrom = (env: NodeJS.ProcessEnv, isPublic: boolean): Where => {
  const hostSetting = env["MCP_HTTP_HOST"]?.trim();
  const allowedSetting = env["MCP_HTTP_ALLOWED_HOSTS"]?.trim();
  const host = hostSetting ? bindHostFrom(hostSetting) : undefined;
  const allowedHosts = allowedSetting ? allowedHostsFrom(allowedSetting) : undefined;
  if (host !== undefined && !isLoopbackAddress(host) && allowedHosts === undefined && !isPublic) {
    throw new Error(
      `MCP_HTTP_HOST "${host}" is not a loopback address, so the listener can be reached from other machines, and without MCP_HTTP_ALLOWED_HOSTS it answers only ` +
        "the loopback Host names: set MCP_HTTP_ALLOWED_HOSTS to the names clients reach it by (a Host of any other name is how a DNS-rebinding page shows itself)",
    );
  }
  return { ...(host === undefined ? {} : { host }), ...(allowedHosts === undefined ? {} : { allowedHosts }) };
};

/** client label -> token */
export type ClientTokens = ReadonlyMap<string, string>;

const TOKEN_PREFIX = "token-";

export const loadTokens = async (source: ClientTokenFiles): Promise<ClientTokens> => {
  const entries =
    source.kind === "file"
      ? [[source.client, (await readFile(source.file, "utf8")).trim()] as const]
      : await Promise.all(
          (await readdir(source.dir))
            .filter((name) => name.startsWith(TOKEN_PREFIX) && name.length > TOKEN_PREFIX.length)
            .sort()
            .map(async (name) => [name.slice(TOKEN_PREFIX.length), (await readFile(join(source.dir, name), "utf8")).trim()] as const),
        );
  // An EMPTY file is a client not configured here (systemd's SetCredential= fallback for a
  // LoadCredential= whose source is absent); a short one is a mistake.
  const present = entries.filter(([, token]) => token.length > 0);
  const short = present.filter(([, token]) => token.length < 16).map(([client]) => client);
  if (short.length > 0) throw new Error(`token too short for: ${short.join(", ")}`);
  if (present.length === 0) throw new Error("no tokens: nobody could call this server");
  return new Map(present);
};

/** Whether an Authorization header carries this token, compared in constant time. */
export const bearerMatches = (header: string | undefined, token: string): boolean => {
  const presented = Buffer.from(header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : "");
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
};

/**
 * The client an Authorization header names, if any. Every token is compared, so
 * the time taken does not say which client's token was nearly right.
 *
 * The token is also what keeps a web page out. Loopback is reachable from any
 * browser on the machine, but a page cannot send an Authorization header without a
 * CORS preflight, and this server answers the preflight with a 401 and no CORS
 * headers, so the browser never sends the real request.
 */
export const clientFor = (header: string | undefined, tokens: ClientTokens): string | undefined =>
  [...tokens].map(([client, token]) => (bearerMatches(header, token) ? client : undefined)).find((c) => c !== undefined);

export type Served = {
  /** The bound port over HTTP, which is the only way to learn it when asked for port 0. */
  readonly port?: number;
  /** The address bound over HTTP: the loopback one, 127.0.0.1, unless MCP_HTTP_HOST names another, which a test holds it to. */
  readonly address?: string;
  readonly close: () => Promise<void>;
};

/** A plain-text answer, which is how this server (and a relay in front of one) refuses and fails. */
export const reply = (res: ServerResponse, status: number, message: string, headers: Readonly<Record<string, string>> = {}): void => {
  res.writeHead(status, { ...PLAIN_TEXT, ...headers }).end(plainBody(message));
};

/** A refusal (serve/gate.ts) as a plain-text answer, with `headers` before the refusal's own. */
const refuse = (res: ServerResponse, refused: Refused, headers: Readonly<Record<string, string>> = {}): void => reply(res, refused.status, refused.message, { ...headers, ...refused.headers });

/**
 * The raw body, or why not: too large (413), hung up on or broken (400), or
 * slower than `timeoutMs` (408; no limit unless one is given, as the HTTP
 * server's own request timeout bounds it).
 */
export const readRawBody = (
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs?: number,
): Promise<{ readonly ok: true; readonly body: Buffer } | { readonly ok: false; readonly status: 400 | 408 | 413 }> =>
  new Promise((resolve) => {
    if (declaredTooLarge(req.headers["content-length"], maxBytes)) return resolve({ ok: false, status: 413 });
    const chunks: Buffer[] = [];
    const total = { bytes: 0 };
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => resolve({ ok: false, status: 408 }), timeoutMs);
    // The first answer given is the one that counts.
    const settle = (answer: { readonly ok: true; readonly body: Buffer } | { readonly ok: false; readonly status: 400 | 408 | 413 }): void => {
      clearTimeout(timer);
      resolve(answer);
    };
    req.on("data", (chunk: Buffer) => {
      total.bytes += chunk.length;
      if (total.bytes > maxBytes) {
        req.destroy();
        settle({ ok: false, status: 413 });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => settle({ ok: true, body: Buffer.concat(chunks) }));
    req.on("error", () => settle({ ok: false, status: 400 }));
    // A client that hangs up mid-body ends neither way.
    req.on("close", () => settle({ ok: false, status: 400 }));
  });

/** The body as JSON, or why not: too large, too slow, or not JSON. */
const readBody = async (req: IncomingMessage, maxBytes: number, timeoutMs?: number): Promise<{ readonly ok: true; readonly body: unknown } | { readonly ok: false; readonly status: 400 | 408 | 413 }> => {
  const raw = await readRawBody(req, maxBytes, timeoutMs);
  return raw.ok ? parseJsonBody(raw.body) : raw;
};

/**
 * One client over stdio, in the protocol generation its first message picks
 * (an `initialize` is 2025, a request carrying 2026-07-28's `_meta` is the
 * new one). The SDK builds the server for that generation and keeps it for
 * the connection; it may build one more first to answer a `server/discover`
 * probe, which costs registration only.
 */
const serveStdio = async (runtime: Runtime): Promise<Served> => {
  const { name } = runtime.options;
  const handle = serveStdioEntry(
    ({ era }) => {
      const server = fresh(runtime, era, "stdio");
      // A 2025 client shares its folders as roots and says when they change; set up before the
      // SDK connects the server, so a change announced at once is not missed. 2026-07-28 deprecated
      // roots and has no way to push them, so there the deployment's roots decide (clientRoots.ts).
      if (era === "legacy") shareRootsOf(server);
      return server;
    },
    {
      onerror: (error: Error) => {
        console.error(`${name}: stdio failed:`, error);
        process.exitCode = 1;
      },
    },
  );
  // stderr: over stdio, stdout IS the protocol.
  console.error(`${name}: on stdio, protocol 2025-11-25 or 2026-07-28 as the client opens; ${describeSettings(runtime.settings)}`);
  return {
    close: async () => {
      shareClientRoots(undefined);
      await handle.close();
    },
  };
};

/**
 * Who may come in over HTTP: how a request names its caller, or is turned
 * away (undefined: a 401), which public Host headers it may carry besides the
 * loopback ones, and how the startup line says so.
 */
type Caller = {
  /** The caller's client name, for the guard and the audit line. */
  readonly client: string;
  /** The key its rate limit counts under. */
  readonly bucket: string;
  readonly shared?: true;
  /** A public caller whose token skips the rate limit (serve/unmetered.ts). */
  readonly unmetered?: true;
  /** Who signed in, with OAuth: for tools (`callerIdentity()`) and, as `ctx.http.authInfo`, for the SDK. */
  readonly identity?: CallerIdentity;
  readonly authInfo?: AuthInfo;
};

/** A request turned away at the door, with the headers that say how to come in (OAuth's `WWW-Authenticate`). */
type Refusal = { readonly refused: number; readonly headers: Readonly<Record<string, string>>; readonly body: string };

type Door = {
  readonly callerOf: (req: IncomingMessage) => Promise<Caller | Refusal>;
  readonly publicHosts: readonly PublicHost[];
  readonly describe: string;
  /** A document the door publishes to anyone, before any sign-in (OAuth's metadata): its body for a GET on that path, else undefined. */
  readonly published?: (path: string) => string | undefined;
};

const UNAUTHORIZED: Refusal = { refused: 401, headers: {}, body: "unauthorized\n" };

/** A client presents its bearer token; its name is its identity and its bucket. */
const tokenDoor = (tokens: ClientTokens): Door => ({
  callerOf: async (req) => {
    const client = clientFor(req.headers.authorization, tokens);
    return client === undefined ? UNAUTHORIZED : { client, bucket: client };
  },
  publicHosts: [],
  describe: `for ${[...tokens.keys()].join(", ")}`,
});

/**
 * Anyone comes in, all as the one client `public` (`public-unmetered` with an
 * unmetered token); each address has its own bucket, except that every caller
 * in one shared range has the range's (serve/public.ts, publicCallerOf).
 */
const publicDoor = (door: PublicDoorSettings): Door => ({
  callerOf: async (req) =>
    publicCallerOf(
      door.clientIpHeader === undefined ? undefined : req.headers[door.clientIpHeader],
      req.socket.remoteAddress,
      door.sharedRanges ?? [],
      await isUnmetered(req.headers.authorization, door.unmetered ?? []),
    ),
  publicHosts: door.hosts,
  describe: describePublic(door),
});

/**
 * Whoever the authorization server signs in, with a token for this server; the
 * token's subject is its name and its bucket. A missing or failed token gets the
 * SDK's challenge: 401 (or 403 for a missing scope) with `WWW-Authenticate`
 * naming the metadata, which this door publishes.
 */
const oauthDoor = (oauth: OAuthResource, verifier: OAuthTokenVerifier, name: string, path: string): Door => {
  const resourceMetadataUrl = resourceMetadataUrlFor(oauth);
  const requiredScopes = oauth.scopes.length === 0 ? undefined : [...oauth.scopes];
  const options = { verifier, resourceMetadataUrl, ...(requiredScopes === undefined ? {} : { requiredScopes }) };
  const metadata = JSON.stringify(resourceMetadataOf(oauth, name));
  const metadataPaths = new Set(metadataPathsFor(oauth, path));
  const host = resourceHostOf(oauth);
  return {
    callerOf: async (req) => {
      try {
        const authInfo = await verifyBearerToken(req.headers.authorization, options);
        const identity = authInfo.extra?.["identity"] as CallerIdentity;
        return { client: identity.subject, bucket: identity.subject, identity, authInfo };
      } catch (error: unknown) {
        const answer = bearerAuthChallengeResponse(error, { resourceMetadataUrl, ...(requiredScopes === undefined ? {} : { requiredScopes }) });
        const headers: Record<string, string> = {};
        answer.headers.forEach((value, key) => {
          if (key === "www-authenticate" || key === "content-type") headers[key] = value;
        });
        return { refused: answer.status, headers, body: await answer.text() };
      }
    },
    publicHosts: host === undefined ? [] : [host],
    describe: `for whoever ${oauth.issuer} signs in, as ${oauth.resource}${oauth.scopes.length === 0 ? "" : ` with ${oauth.scopes.join(" ")}`}`,
    published: (asked) => (metadataPaths.has(asked) ? metadata : undefined),
  };
};

/**
 * The record of the outbox files each held client's calls handed back, which
 * the file endpoints serve it and nothing else (serve/ownFiles.ts): kept only
 * where there is an outbox and a client with a ceiling of its own, for
 * MCP_HTTP_FILES_HELD_MAX_AGE_MIN (`heldMaxAgeMinOf`).
 */
const ownFilesFor = (files: FileEndpoints | undefined, settings: GuardSettings): OwnFiles | undefined =>
  files?.outbox === undefined || Object.keys(settings.clientMaxAccess ?? {}).length === 0
    ? undefined
    : makeOwnFiles({ outbox: files.outbox, maxAgeMs: heldMaxAgeMinOf(files) * 60_000 });

/**
 * Stateless: no session id, and a fresh server per request. Nothing about a
 * connection outlives its request, so a restart of the service costs a session
 * only the call that was in flight, and a client that hangs up cancels its
 * call (the request's signal aborts with the response).
 *
 * Both protocol generations on the one route, told apart by the body: a
 * request carrying 2026-07-28's `_meta` goes to the SDK's handler for that
 * revision (which answers JSON, or a stream once a call reports progress),
 * everything else is 2025-11-25 and earlier, answered with JSON, or
 * with a stream for a call that asks for progress (asksProgress). Plain
 * clients (a script with curl) read one JSON answer.
 */
const serveHttp = async (
  runtime: Runtime,
  port: number,
  door: Door,
  limits: Limits,
  where: Where & Route,
  files?: FileEndpoints,
  sharedLimits: Pick<Limits, "ratePerSec" | "burst"> = limits,
): Promise<Served> => {
  const { options } = runtime;
  const bindAddress = where.host ?? LOOPBACK_ADDRESS;
  const allowedHosts = where.allowedHosts ?? [];
  const admitted = makeAdmission(limits, sharedLimits);
  const state = { bound: 0 };
  const onerror = (error: Error): void => console.error(`${options.name}: request failed:`, error);
  const ownFiles = ownFilesFor(files, runtime.settings);
  // GET routes and resource updates (serve/live.ts), for a server that asked for them.
  const { live } = options;
  const openCalls = makeOpenCalls(live?.limits);
  const updateBus = live?.updates === undefined ? undefined : makeUpdateBus(live.updates, runtime.log);
  const modernRuntime: Runtime = updateBus === undefined ? runtime : { ...runtime, pushesUpdates: true };
  const modern = modernHandler(modernRuntime, limits.maxBodyBytes, onerror, ownFiles, updateBus);
  const serveModern = toNodeHandler(modern, { onerror, maxRequestBodySize: limits.maxBodyBytes });

  // With an inbox on, nothing but these bounds stops a body from taking as long as it likes to arrive
  // (the HTTP server's own request timeout is off then, for the one route that needs a longer one), so
  // a refusal made before a body is read closes the connection, and the one route that reads a body
  // of its own kind bounds it.
  const early: Readonly<Record<string, string>> = files?.inbox === undefined ? {} : { connection: "close" };
  const bodyTimeoutMs = files?.inbox === undefined ? undefined : Math.min(REQUEST_TIMEOUT_MS, limits.timeoutMs);

  const answer = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const document = door.published === undefined || req.method !== "GET" ? undefined : door.published(pathnameOf(req.url) ?? "");
    if (document !== undefined) {
      const wrongHost = hostRefusal(req.headers.host, state.bound, door.publicHosts, allowedHosts);
      if (wrongHost !== undefined) return refuse(res, wrongHost, early);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "max-age=3600", "access-control-allow-origin": "*", ...early });
      res.end(document);
      return;
    }
    const caller = await door.callerOf(req);
    if ("refused" in caller) {
      res.writeHead(caller.refused, { "content-type": "text/plain; charset=utf-8", ...caller.headers, ...early });
      res.end(caller.body);
      return;
    }
    const { client, identity } = caller;
    const wrongHost = hostRefusal(req.headers.host, state.bound, door.publicHosts, allowedHosts);
    if (wrongHost !== undefined) return refuse(res, wrongHost, early);
    // The file endpoints, when switched on, are checked before the one route; with none on this is never reached.
    const fileRoute = files === undefined ? undefined : fileRouteOf(req.url, files);
    if (files !== undefined && fileRoute !== undefined) {
      const turn = admitted(caller);
      if (!turn.allowed) return refuse(res, tooManyRequests(turn.retryAfterSec), early);
      const limited = hasClientCeiling(runtime.settings, client);
      return serveFile({ files, service: options.name, client, limited, ...(ownFiles === undefined ? {} : { ownFiles }), log: runtime.log, reply, timeoutMs: limits.timeoutMs }, fileRoute, req, res);
    }
    // A GET route of the server's own: the same door and the same rate, and no time limit, since a stream has no end to wait for.
    const route = routeFor(live, req.url, where.path);
    if (route !== undefined) {
      if (req.method !== "GET") return refuse(res, { status: 405, message: "GET only", headers: { allow: "GET" } }, early);
      const turn = admitted(caller);
      if (!turn.allowed) return refuse(res, tooManyRequests(turn.retryAfterSec), early);
      const place = openCalls.admit(client, res);
      if ("retryAfterSec" in place) return refuse(res, tooManyStreams(place.retryAfterSec), early);
      return runRoute(route, { client, ...(identity === undefined ? {} : { identity }), req, res, signal: place.signal, target: req.url }, runtime.log);
    }
    const offRoute = routeRefusal(req.url, req.method, where.path);
    if (offRoute !== undefined) return refuse(res, offRoute, early);

    const step = admitted(caller);
    if (!step.allowed) return refuse(res, tooManyRequests(step.retryAfterSec), early);

    const read = await readBody(req, limits.maxBodyBytes, bodyTimeoutMs);
    if (!read.ok) {
      if (read.status === 408) return reply(res, 408, `body not received within ${bodyTimeoutMs} ms`, { connection: "close" });
      return refuse(res, bodyRefusal(read.status, limits.maxBodyBytes));
    }

    // Node's request types a method as optional; the SDK's adapter wants it, and a request always has one.
    const incoming = req as NodeIncomingMessageLike;
    if (caller.authInfo !== undefined) incoming.auth = caller.authInfo;
    // A `subscriptions/listen` request is a stream: it takes a place like a GET route does, before anything is served.
    if (live?.updates !== undefined && isListenRequest(read.body)) {
      const place = openCalls.admit(client, res);
      if ("retryAfterSec" in place) return refuse(res, tooManyStreams(place.retryAfterSec));
    }
    const dispatch = await dispatchOf(await toWebRequest(incoming, read.body), read.body);
    const server = dispatch.era === "legacy" ? fresh(runtime, "legacy", "http", ownFiles) : undefined;
    res.on("close", () => void server?.close());
    const timer = setTimeout(() => {
      if (!res.headersSent) refuse(res, noAnswerWithin(limits.timeoutMs));
      void server?.close();
    }, limits.timeoutMs);
    try {
      if (dispatch.era === "modern" || server === undefined) {
        await requestContext.run({ client, ...(identity === undefined ? {} : { identity }) }, () => serveModern(incoming, res, read.body));
        return;
      }
      // No session id generator is what makes the transport stateless.
      const transport = new NodeStreamableHTTPServerTransport({ enableJsonResponse: dispatch.json });
      await server.connect(transport);
      await requestContext.run({ client, ...(identity === undefined ? {} : { identity }) }, () => transport.handleRequest(incoming as IncomingMessage & { auth?: AuthInfo }, res, read.body));
    } catch (error: unknown) {
      console.error(`${options.name}: request failed:`, error);
      if (!res.headersSent) refuse(res, INTERNAL_ERROR);
    } finally {
      clearTimeout(timer);
    }
  };

  const http = createServer((req, res) => {
    // Nothing a request can do may take the process down: a handler that throws is a 500, not an unhandled rejection.
    answer(req, res).catch((error: unknown) => {
      console.error(`${options.name}: request failed:`, error);
      if (!res.headersSent) refuse(res, INTERNAL_ERROR);
      else res.destroy();
    });
  });
  // A client that trickles its REQUEST cannot hold a socket either; the handler's own limit is above.
  // An inbox takes files, which take longer than a JSON-RPC message to arrive, and Node's timeout is for
  // every request alike and cannot be lifted for one. So with an inbox it is off, and what it did is
  // done where each request is known: the one route's body has `bodyTimeoutMs`, a refusal closes the
  // connection (`early`), and an authenticated upload has an inactivity limit and a total one of its own
  // (serve/filesServe.ts). The headers still have their 10 s.
  http.requestTimeout = files?.inbox === undefined ? REQUEST_TIMEOUT_MS : 0;
  http.headersTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, bindAddress, resolve);
  });
  const bound = (http.address() as AddressInfo).port;
  state.bound = bound;
  // stderr, never stdout: the rule every server here keeps, whatever the transport.
  const alsoHosts = allowedHosts.length === 0 ? "" : `, and Host ${allowedHosts.map(allowedHostText).join(", ")}`;
  const alsoFiles = files === undefined ? "" : `; ${describeFiles(files)}`;
  console.error(`${options.name}: listening on http://${urlHost(bindAddress)}:${bound}${where.path} ${door.describe}${alsoHosts}${alsoFiles}; ${describeSettings(runtime.settings)}`);
  // Retention of the file folders (MCP_HTTP_FILES_MAX_AGE_MIN): nothing starts unless it is set.
  const sweeping = files === undefined ? undefined : startSweeping(files, { service: options.name, log: runtime.log });
  return {
    port: bound,
    address: (http.address() as AddressInfo).address,
    close: async () => {
      await sweeping?.stop();
      openCalls.closeAll();
      await updateBus?.close();
      await modern.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
};

export const serve = async (options: ServeOptions): Promise<Served> => {
  const env = options.env ?? process.env;
  checkPolicy(options.name, options.register, options.policy);
  checkRoutes(options.name, options.live?.routes);
  const listen = listenFrom(env);
  const settings = options.settings ?? guardSettingsFrom(env);
  if (listen.kind === "public") checkPublicServer(options, settings, (listen.unmetered ?? []).length > 0);
  if (listen.kind !== "stdio") checkApprovalsTime(options.name, settings, limitsFrom(env).timeoutMs);
  guardEgress(env);
  installKeepAlive(env);
  const runtime: Runtime = runtimeOf(options, settings);
  switch (listen.kind) {
    case "stdio":
      return serveStdio(runtime);
    case "http":
      return serveHttp(runtime, listen.port, tokenDoor(await loadTokens(listen.tokens)), limitsFrom(env), listen, listen.files);
    case "oauth": {
      const verifier = await makeVerifier(listen.oauth, { env, log: runtime.log });
      return serveHttp(runtime, listen.port, oauthDoor(listen.oauth, verifier, options.title ?? options.name, listen.path), limitsFrom(env), listen);
    }
    case "public":
      return serveHttp(runtime, listen.port, publicDoor(listen), limitsFrom(env), listen, undefined, sharedRateFrom(env));
  }
};
