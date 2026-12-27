import { WebStandardStreamableHTTPServerTransport, type McpServer } from "@modelcontextprotocol/server";

import { allowedHostsFrom } from "./serve/bind.js";
import { describeSettings, guardSettingsFrom } from "./serve/confirm.js";
import { guardEgress } from "./serve/egress.js";
import {
  bodyRefusal,
  declaredTooLarge,
  dispatchOf,
  hostRefusal,
  INTERNAL_ERROR,
  mcpPathFrom,
  noAnswerWithin,
  parseJsonBody,
  PLAIN_TEXT,
  plainBody,
  type Refused,
  routeRefusal,
  tooManyRequests,
} from "./serve/gate.js";
import { requestContext } from "./serve/guard.js";
import { limitsFrom, type Limits, makeAdmission, type Metered, sharedRateFrom } from "./serve/limits.js";
import { type AllowedHost, checkSharedRate, clientIpHeaderFrom, describePublic, publicCallerOf, publicDoorFrom, type PublicDoorSettings } from "./serve/public.js";
import { checkApprovalsTime, checkPolicy, checkPublicServer, fresh, modernHandler, runtimeOf, type ServeOptions } from "./serve/runtime.js";
import { isUnmetered } from "./serve/unmetered.js";
import { pacedKeys, useSlotSource } from "./pacer.js";
import { isPacerNamespace, PACER_BINDING, sharedSlots } from "./sharedPacer.js";
import type { WorkerContext } from "./workerData.js";

export { identityOf, versionOf, type PackageIdentity } from "./identity.js";
export { PACER_BINDING, PACER_CLASS, UpstreamPacer } from "./sharedPacer.js";
export type { ServeOptions } from "./serve/runtime.js";
export { openDataPack, PackReplacedError, type DataPack, type PackCatalog, type PackEntry } from "./dataPack.js";
export {
  bucketOf,
  d1Of,
  DATA_BINDING,
  followPointer,
  gunzipInto,
  isFormat,
  parsePointer,
  type BindingPointer,
  type D1Like,
  type D1StatementLike,
  type DataBucket,
  type DataObject,
  type DataPointer,
  type DataRange,
  type Followed,
  type WorkerContext,
  type Follower,
  type FollowOptions,
  type ObjectPointer,
} from "./workerData.js";

/**
 * A public server (serve/public.ts: no sign-in, read-only tools) as a
 * Cloudflare Worker: `export default serveWorker({ ... })`, with the options a
 * server gives `serve` on Node. The same checks run in the same order with the
 * same answers (serve/gate.ts), the same guard and audit lines, a fresh server
 * per request, both protocol generations; only reading the body and writing
 * the answer are the Worker's own.
 *
 * The configuration is the Node listener's variables, as the Worker's
 * variables and secrets. With the nodejs_compat flag and a compatibility_date
 * of 2025-04-01 or later Workers put them in `process.env` before the module
 * runs, so they are read once, at startup, as on Node, and server code that
 * reads `process.env` (a toolset, a key) sees them too. A configuration that
 * would not start on Node does not start here either: the error is thrown
 * while the module loads, so the Worker is not deployed.
 *
 * Only public mode: a Worker has no files for tokens or an inbox, and OAuth
 * sign-in stays on Node. MCP_HTTP_PORT and MCP_HTTP_HOST mean nothing here,
 * the caller is the address Cloudflare puts in `cf-connecting-ip`, and the
 * rate limit is Cloudflare's Rate Limiting bindings when the Worker has them
 * (`MCP_RATE_LIMITER` per caller, `MCP_SHARED_RATE_LIMITER` per shared range),
 * else the in-memory buckets of serve/limits.ts, which are per isolate.
 *
 * Calls to an upstream are paced across every isolate when the Worker binds
 * MCP_PACER, a Durable Object namespace of the class UpstreamPacer, which the
 * server's Worker module re-exports (sharedPacer.ts): every pacer made with a
 * key (makePacer) then takes its turns from that upstream's object. Without
 * the binding each isolate paces its own calls, and the isolate's first
 * request logs that it does.
 *
 * A server with public data (workerData.ts) declares R2 buckets or D1
 * databases in its worker.json; they reach its code only with a request, like
 * the pacer, so `bind` is called with the Worker's `env` at each request,
 * before the answer, with the request's execution context when it has one,
 * and hands the bindings to the server's own data adapters (bucketOf, d1Of,
 * followPointer's bind). A `bind` that throws is a 500 for that request.
 *
 * Usage is counted when the Worker binds an Analytics Engine dataset as
 * MCP_USAGE (serve/usage.ts): each tool call and each `initialize` is one data
 * point, written from the guard's audit line with the client's User-Agent label
 * and nothing about the caller. The binding is read at each request, and with
 * none nothing is written.
 */

/** The header Cloudflare sets to the address a request came from; the client cannot set it. */
export const CALLER_HEADER = "cf-connecting-ip";

/** A Cloudflare Rate Limiting binding, as the Worker's `env` carries it. */
export type RateLimit = { readonly limit: (options: { readonly key: string }) => Promise<{ readonly success: boolean }> };

/** The Worker's `env`: its variables, and the two Rate Limiting bindings this entry uses when they are there. */
export type WorkerEnv = Readonly<Record<string, unknown>> & {
  readonly MCP_RATE_LIMITER?: RateLimit;
  readonly MCP_SHARED_RATE_LIMITER?: RateLimit;
  /** The shared pacer's Durable Object namespace (sharedPacer.ts). */
  readonly MCP_PACER?: unknown;
  /** An Analytics Engine dataset (serve/usage.ts): each tool call and `initialize` is written to it when it is bound. */
  readonly MCP_USAGE?: unknown;
};

/** What `export default` gives the Workers runtime. */
export type WorkerHandler = { readonly fetch: (request: Request, env?: WorkerEnv, ctx?: unknown) => Promise<Response> };

/** The periods a Rate Limiting binding may have, in seconds. */
export const RATE_LIMIT_PERIODS = [10, 60] as const;

/** Everything a Worker reads from its variables, once, at startup. */
export type WorkerConfig = {
  readonly path: string;
  readonly door: PublicDoorSettings;
  readonly allowedHosts: readonly AllowedHost[];
  readonly limits: Limits;
  readonly sharedLimits: Pick<Limits, "ratePerSec" | "burst">;
  /** The period of the Rate Limiting bindings, the Retry-After of a request they refuse (MCP_HTTP_RATE_LIMIT_PERIOD). */
  readonly ratePeriodSec: number;
};

/**
 * The Worker's configuration, or a throw for one that must not start: the
 * public listener's checks (serve/public.ts, publicDoorFrom), and the
 * settings that only a Node listener can honour refused by name.
 */
export const workerConfigFrom = (env: NodeJS.ProcessEnv): WorkerConfig => {
  if (env["MCP_HTTP_OAUTH_ISSUER"]?.trim()) throw new Error("MCP_HTTP_OAUTH_ISSUER is set: a Worker serves only a public server (MCP_HTTP_PUBLIC_HOSTS); serve OAuth sign-in on Node");
  const publicHosts = env["MCP_HTTP_PUBLIC_HOSTS"]?.trim();
  if (!publicHosts) {
    throw new Error(
      "MCP_HTTP_PUBLIC_HOSTS is not set: a Worker serves only a public server, whose tools read, to anyone; set it to the host names the Worker is reached by. " +
        "The Worker reads its variables from process.env, which needs the nodejs_compat flag and a compatibility_date of 2025-04-01 or later",
    );
  }
  const ipHeader = env["MCP_HTTP_CLIENT_IP_HEADER"]?.trim();
  if (ipHeader && clientIpHeaderFrom(ipHeader) !== CALLER_HEADER) {
    throw new Error(`MCP_HTTP_CLIENT_IP_HEADER "${ipHeader}" is set: on Workers the caller is the address Cloudflare puts in ${CALLER_HEADER}, which no client can set; leave it unset`);
  }
  checkSharedRate(env);
  const door = publicDoorFrom(env, publicHosts);
  const allowed = env["MCP_HTTP_ALLOWED_HOSTS"]?.trim();
  return {
    path: mcpPathFrom(env),
    door: { ...door, clientIpHeader: CALLER_HEADER },
    allowedHosts: allowed ? allowedHostsFrom(allowed) : [],
    limits: limitsFrom(env),
    sharedLimits: sharedRateFrom(env),
    ratePeriodSec: ratePeriodFrom(env["MCP_HTTP_RATE_LIMIT_PERIOD"]),
  };
};

/** MCP_HTTP_RATE_LIMIT_PERIOD: 10 or 60 (seconds), as the bindings are declared; 60 when unset. */
const ratePeriodFrom = (raw: string | undefined): number => {
  const value = raw?.trim();
  if (!value) return 60;
  const period = Number(value);
  if (!(RATE_LIMIT_PERIODS as readonly number[]).includes(period)) {
    throw new Error(`MCP_HTTP_RATE_LIMIT_PERIOD "${value}" is not ${RATE_LIMIT_PERIODS.join(" or ")}: write the period the Rate Limiting bindings are declared with`);
  }
  return period;
};

/** A refusal (serve/gate.ts) as a Response: the bytes the Node listener writes for it. */
const plain = (refused: Refused): Response => new Response(plainBody(refused.message), { status: refused.status, headers: { ...PLAIN_TEXT, ...refused.headers } });

/** The body, up to `maxBytes`: what the Node listener's readRawBody reads, from a web stream. */
const readBody = async (request: Request, maxBytes: number): Promise<{ readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly status: 400 | 413 }> => {
  if (declaredTooLarge(request.headers.get("content-length"), maxBytes)) return { ok: false, status: 413 };
  if (request.body === null) return { ok: true, bytes: new Uint8Array() };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  const total = { bytes: 0 };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total.bytes += value.length;
      if (total.bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400 };
  }
  const bytes = new Uint8Array(total.bytes);
  chunks.reduce((at, chunk) => (bytes.set(chunk, at), at + chunk.length), 0);
  return { ok: true, bytes };
};

/**
 * A Response whose body, when it ends, fails or is cancelled, calls `done`:
 * an SSE answer outlives the handler that returned it, and the server that
 * writes it and the time limit both last until it ends, as on Node, where
 * the listener waits for the whole answer to be written.
 */
const endingWith = (response: Response, done: () => void): Response => {
  if (response.body === null) {
    done();
    return response;
  }
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({ flush: () => done() });
  response.body.pipeTo(writable).catch(() => done());
  return new Response(readable, { status: response.status, statusText: response.statusText, headers: response.headers });
};

/** A binding as `env` holds it, or undefined; anything else under that name is a mistake in the Worker's configuration. */
const bindingOf = (env: WorkerEnv | undefined, name: "MCP_RATE_LIMITER" | "MCP_SHARED_RATE_LIMITER"): RateLimit | undefined => {
  const value = env?.[name];
  if (value === undefined) return undefined;
  if (typeof (value as Partial<RateLimit> | null)?.limit !== "function") throw new Error(`${name} is not a Rate Limiting binding: declare it as one, or remove it`);
  return value;
};

/**
 * The pacing of this isolate's upstream calls, from the Worker's `env`: a
 * binding reaches a Worker's code only with a request, so it is read at each
 * one (the same object every time), and the first says once how calls are
 * paced, when the server paces any.
 */
const pacingOf = (name: string, deadlineMs: number): ((env: WorkerEnv | undefined) => void) => {
  const seen: { binding?: unknown; told?: true } = {};
  return (env) => {
    const binding = env?.[PACER_BINDING];
    if (seen.told === true && binding === seen.binding) return;
    if (binding !== undefined && !isPacerNamespace(binding)) throw new Error(`${PACER_BINDING} is not a Durable Object namespace binding: declare it as one, of the class UpstreamPacer, or remove it`);
    useSlotSource(binding === undefined ? undefined : sharedSlots(binding, deadlineMs));
    seen.binding = binding;
    const keys = pacedKeys();
    if (seen.told === undefined && keys.length > 0) {
      console.error(
        binding === undefined
          ? `${name}: ${PACER_BINDING} is not bound, so this isolate paces its calls to ${keys.join(", ")} on its own; bind it to pace them across every isolate`
          : `${name}: calls to ${keys.join(", ")} are paced across every isolate through ${PACER_BINDING}`,
      );
    }
    seen.told = true;
  };
};

/**
 * The Worker for a public server. Everything that can be checked before a
 * request is checked here, while the module loads.
 */
export const serveWorker = (options: ServeOptions & { readonly bind?: (env: WorkerEnv, ctx?: WorkerContext) => void }): WorkerHandler => {
  const env = options.env ?? (globalThis as { readonly process?: { readonly env?: NodeJS.ProcessEnv } }).process?.env ?? {};
  checkPolicy(options.name, options.register, options.policy);
  const config = workerConfigFrom(env);
  const settings = options.settings ?? guardSettingsFrom(env);
  checkPublicServer(options, settings, (config.door.unmetered ?? []).length > 0);
  checkApprovalsTime(options.name, settings, config.limits.timeoutMs);
  guardEgress(env);
  const runtime = runtimeOf(options, settings, true);
  const onerror = (error: Error): void => console.error(`${options.name}: request failed:`, error);
  const modern = modernHandler(runtime, config.limits.maxBodyBytes, onerror);
  const inMemory = makeAdmission(config.limits, config.sharedLimits);
  const pacing = pacingOf(options.name, config.limits.timeoutMs);
  const { door, path, allowedHosts, limits } = config;
  console.error(`${options.name}: on Workers at ${path} ${describePublic(door)}; ${describeSettings(settings)}`);

  /** Step 5: Cloudflare's binding for the caller's kind when the Worker has it, else the in-memory bucket. */
  const admitted = async (caller: Metered, workerEnv: WorkerEnv | undefined): Promise<{ readonly allowed: boolean; readonly retryAfterSec: number }> => {
    const binding = caller.unmetered === true ? undefined : bindingOf(workerEnv, caller.shared === true ? "MCP_SHARED_RATE_LIMITER" : "MCP_RATE_LIMITER");
    if (binding === undefined) return inMemory(caller);
    const { success } = await binding.limit({ key: caller.bucket });
    return success ? { allowed: true, retryAfterSec: 0 } : { allowed: false, retryAfterSec: config.ratePeriodSec };
  };

  const answer = async (request: Request, workerEnv: WorkerEnv | undefined): Promise<Response> => {
    const caller = publicCallerOf(request.headers.get(CALLER_HEADER) ?? undefined, undefined, door.sharedRanges ?? [], await isUnmetered(request.headers.get("authorization"), door.unmetered ?? []));
    // No port is bound, so no loopback Host is this Worker's: only the listed names. The URL's host is the Host header's on Workers; a Request made in code may carry only the URL.
    const wrongHost = hostRefusal(request.headers.get("host") ?? new URL(request.url).host, undefined, door.hosts, allowedHosts);
    if (wrongHost !== undefined) return plain(wrongHost);
    const offRoute = routeRefusal(request.url, request.method, path);
    if (offRoute !== undefined) return plain(offRoute);
    const turn = await admitted(caller, workerEnv);
    if (!turn.allowed) return plain(tooManyRequests(turn.retryAfterSec));
    const read = await readBody(request, limits.maxBodyBytes);
    if (!read.ok) return plain(bodyRefusal(read.status, limits.maxBodyBytes));
    const parsed = parseJsonBody(read.bytes);
    if (!parsed.ok) return plain(bodyRefusal(parsed.status, limits.maxBodyBytes));

    const { body } = parsed;
    const usage = runtime.usage?.requestOf(workerEnv, request.headers.get("user-agent"));
    runtime.usage?.initialize(body, usage);
    const dispatch = await dispatchOf(request, body);
    const server: McpServer | undefined = dispatch.era === "legacy" ? fresh(runtime, "legacy", "http") : undefined;
    const close = (): void => void server?.close();
    // Step 7's limit covers the whole answer, a stream included: when it runs out before the answer starts, a 504;
    // after, the server is closed, which ends the stream, as the Node listener's timer does.
    const timer: { id?: ReturnType<typeof setTimeout> } = {};
    const done = (): void => {
      clearTimeout(timer.id);
      close();
    };
    const timedOut = new Promise<Response>((resolve) => {
      timer.id = setTimeout(() => {
        close();
        resolve(plain(noAnswerWithin(limits.timeoutMs)));
      }, limits.timeoutMs);
    });
    const served = requestContext.run({ client: caller.client, ...(usage === undefined ? {} : { usage }) }, async (): Promise<Response> => {
      if (dispatch.era === "modern" || server === undefined) return endingWith(await modern.fetch(request, { parsedBody: body }), done);
      // No session id generator is what makes the transport stateless.
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: dispatch.json });
      await server.connect(transport);
      return endingWith(await transport.handleRequest(request, { parsedBody: body }), done);
    });
    try {
      return await Promise.race([served, timedOut]);
    } catch (error: unknown) {
      console.error(`${options.name}: request failed:`, error);
      done();
      return plain(INTERNAL_ERROR);
    }
  };

  return {
    fetch: async (request, workerEnv, ctx) => {
      // Nothing a request can do may take the isolate down: a handler that throws is a 500.
      try {
        pacing(workerEnv);
        options.bind?.(workerEnv ?? {}, typeof (ctx as Partial<WorkerContext> | undefined)?.waitUntil === "function" ? (ctx as WorkerContext) : undefined);
        return await answer(request, workerEnv);
      } catch (error: unknown) {
        console.error(`${options.name}: request failed:`, error);
        return plain(INTERNAL_ERROR);
      }
    },
  };
};
