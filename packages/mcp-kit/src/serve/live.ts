import type { IncomingMessage, ServerResponse } from "node:http";

import type { ServerEvent, ServerEventBus } from "@modelcontextprotocol/server";

import { pathnameOf } from "./gate.js";
import { requestContext } from "./guard.js";
import type { CallerIdentity } from "./oauthResource.js";

/**
 * Two opt-in extras an HTTP server can add beside its one POST route, for a
 * server whose clients want to be told when something changed instead of
 * asking again and again:
 *
 *  - GET routes: a stream (Server-Sent Events) or a long poll, answered for
 *    a caller who passed the same door as an MCP request (the same bearer
 *    token, Host check and rate limit), and not subject to the per-request
 *    time limit, which exists for a tool call that never returns;
 *  - resource updates: the MCP `resources/updated` notification, over the
 *    `subscriptions/listen` stream that protocol revision 2026-07-28
 *    defines. The server stays stateless: a listen is one long request and a
 *    fresh server instance answers it, so a change reaches only the clients
 *    that hold a stream open, and a 2025-era client (whose `resources/subscribe`
 *    needs a session this server does not keep) is not offered the capability.
 *
 * Neither exists unless a server passes `live` to `serve`; every other server
 * behaves as before. Neither exists over stdio or on a Worker.
 */

/** What a route handler is given: the caller, the request and its response, and a signal for the end of the connection. */
export type GetCall = {
  /** The client the bearer token names (or the signed-in subject). */
  readonly client: string;
  readonly identity?: CallerIdentity;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  /** Aborted when the caller hangs up and when the server is closing: stop writing, release what the route holds. */
  readonly signal: AbortSignal;
};

export type GetRoute = {
  /** Where it answers, below the MCP route: `/events` on an MCP route at `/mcp` is `/mcp/events`. Starts with a slash, no trailing one. */
  readonly path: string;
  /**
   * Answers the request, to the end of the response (or to the signal's abort). It runs inside `requestContext`,
   * so the server's `client()` reads the caller as it does in a tool. A throw before headers go out is a 500.
   */
  readonly handle: (call: GetCall) => Promise<void> | void;
};

/** A source of resource changes, switched on while at least one `subscriptions/listen` stream is open. */
export type ResourceUpdates = {
  /** Starts watching for changes and calls `publish(uri)` for each resource that changed; returns how to stop. Called when the first stream opens and stopped when the last closes. */
  readonly start: (publish: (uri: string) => void) => Promise<() => void | Promise<void>>;
  /** Whether a client may be told of a resource: false keeps the notification from a stream whose caller may not read it. Default: yes. */
  /** How long to wait before starting the source again when it fails, doubling up to the second number, in milliseconds. Default 500 and 30000. */
  readonly retryMs?: readonly [number, number];
  readonly mayHear?: (client: string, uri: string) => boolean | Promise<boolean>;
};

/**
 * How many streams a server holds open, and for how long. A stream is a socket, a heartbeat and some memory for as
 * long as it lives, so the number is bounded for each client and for the server, and a stream is ended after an age,
 * which a client resumes from its last event id like any other drop. A long poll counts as a stream, and so does a
 * `subscriptions/listen` request.
 */
export type LiveLimits = {
  /** Open streams one client may hold. Default 16. */
  readonly maxPerClient?: number;
  /** Open streams the server holds in all. Default 256. */
  readonly maxTotal?: number;
  /** How long a stream lives before the server ends it, in milliseconds. Default one hour. */
  readonly maxAgeMs?: number;
};

export const DEFAULT_LIVE_LIMITS: Required<LiveLimits> = { maxPerClient: 16, maxTotal: 256, maxAgeMs: 3_600_000 };

export type Live = {
  readonly routes?: readonly GetRoute[];
  readonly updates?: ResourceUpdates;
  readonly limits?: LiveLimits;
};

/** The route a request is for: the path matches one, and it is under the MCP route's own path. */
export const routeFor = (live: Live | undefined, target: string | undefined, mcpPath: string): GetRoute | undefined => {
  const path = pathnameOf(target);
  if (live?.routes === undefined || path === undefined) return undefined;
  return live.routes.find((r) => `${mcpPath}${r.path}` === path);
};

/** Throws, at startup, for a route that could never be reached. */
export const checkRoutes = (name: string, routes: readonly GetRoute[] | undefined): void => {
  const seen = new Set<string>();
  for (const route of routes ?? []) {
    if (!/^\/[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/u.test(route.path) || route.path.split("/").some((s) => s === "." || s === "..")) {
      throw new Error(`${name}: the GET route "${route.path}" is not a path below the MCP route: start with a slash, no trailing one, no query`);
    }
    if (seen.has(route.path)) throw new Error(`${name}: the GET route ${route.path} is listed twice`);
    seen.add(route.path);
  }
};

/** The calls still open, so closing the server can end them: an open stream would otherwise hold the listener open for ever. */
export type OpenCalls = {
  /** Takes a place for a stream of `client`'s on `res`, or says how long to wait: over a cap, nothing is taken. */
  readonly admit: (client: string, res: ServerResponse) => { readonly signal: AbortSignal } | { readonly retryAfterSec: number };
  readonly closeAll: () => void;
  readonly count: () => number;
};

/** How long a stream is given to finish after the signal that ends it, before its connection is cut. */
const GRACE_MS = 2000;

export const makeOpenCalls = (limits: LiveLimits | undefined): OpenCalls => {
  const { maxPerClient, maxTotal, maxAgeMs } = { ...DEFAULT_LIVE_LIMITS, ...limits };
  const open = new Map<ServerResponse, { readonly controller: AbortController; readonly client: string }>();
  const heldBy = (client: string): number => [...open.values()].filter((entry) => entry.client === client).length;
  const cut = (res: ServerResponse, controller: AbortController): void => {
    controller.abort();
    if (!res.writableEnded) res.end();
    res.destroy();
  };
  return {
    admit: (client, res) => {
      if (open.size >= maxTotal || heldBy(client) >= maxPerClient) return { retryAfterSec: 5 };
      const controller = new AbortController();
      open.set(res, { controller, client });
      // The age: the route is told first (its signal), and a route that does not finish is cut after a short grace.
      const age = setTimeout(() => {
        controller.abort();
        const grace = setTimeout(() => cut(res, controller), GRACE_MS);
        grace.unref();
        res.once("close", () => clearTimeout(grace));
      }, maxAgeMs);
      age.unref();
      res.on("close", () => {
        clearTimeout(age);
        open.delete(res);
        controller.abort();
      });
      return { signal: controller.signal };
    },
    closeAll: () => {
      for (const [res, { controller }] of [...open]) cut(res, controller);
      open.clear();
    },
    count: () => open.size,
  };
};

/** Whether a parsed request body is `subscriptions/listen`: the one MCP request that is a stream. */
export const isListenRequest = (body: unknown): boolean =>
  (Array.isArray(body) ? body : [body]).some((message) => typeof message === "object" && message !== null && (message as { method?: unknown }).method === "subscriptions/listen");

/** Runs a route for a caller who passed the door, as a tool call would run. */
export const runRoute = async (route: GetRoute, call: Omit<GetCall, "url"> & { readonly target: string | undefined }, log: (line: string) => void): Promise<void> => {
  const { target, ...rest } = call;
  const url = new URL(target ?? "/", "http://localhost");
  try {
    await requestContext.run({ client: call.client, ...(call.identity === undefined ? {} : { identity: call.identity }) }, async () => route.handle({ ...rest, url }));
  } catch (error: unknown) {
    log(`GET ${route.path} failed: ${error instanceof Error ? error.message : String(error)}`);
    if (!call.res.headersSent) call.res.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end("internal error\n");
    else call.res.destroy();
  }
};

/** The first and the longest wait before the source is started again, in milliseconds. */
const START_RETRY_MS = [500, 30_000] as const;

type Listener = { readonly client: string; readonly listener: (event: ServerEvent) => void };

/**
 * The bus the SDK's `subscriptions/listen` streams subscribe to. It is the
 * SDK's own seam for a change source: this one starts the source with the
 * first stream and stops it with the last, and tells each stream only of the
 * resources its caller may hear of (the stream's `subscribe` runs inside the
 * request, so the caller is the request's client).
 */
export const makeUpdateBus = (updates: ResourceUpdates, log: (line: string) => void): ServerEventBus & { readonly close: () => Promise<void> } => {
  const listeners = new Set<Listener>();
  let stopping: Promise<void> | undefined;
  let source: Promise<(() => void | Promise<void>) | undefined> | undefined;

  const publish = (uri: string): void => {
    for (const entry of [...listeners]) {
      void Promise.resolve(updates.mayHear === undefined ? true : updates.mayHear(entry.client, uri)).then(
        (heard) => {
          if (heard && listeners.has(entry)) entry.listener({ kind: "resource_updated", uri });
        },
        (error: unknown) => log(`resource updates: checking who may hear of ${uri} failed: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
  };

  /** The source is retried, with a growing delay, for as long as a stream is waiting for it: a stream with no source would never be told of anything. */
  const startSource = (): void => {
    const [first, longest] = updates.retryMs ?? START_RETRY_MS;
    let delay: number = first;
    const attempt = (): Promise<(() => void | Promise<void>) | undefined> =>
      updates.start(publish).catch(async (error: unknown) => {
        log(`resource updates: starting failed: ${error instanceof Error ? error.message : String(error)}`);
        if (listeners.size === 0) return undefined;
        await new Promise<void>((resolve) => setTimeout(resolve, delay).unref());
        delay = Math.min(delay * 2, longest);
        // Gone while waiting: nobody is left to tell.
        return listeners.size === 0 ? undefined : attempt();
      });
    source = (stopping ?? Promise.resolve()).then(attempt);
  };

  const stopSource = (): void => {
    const running = source;
    source = undefined;
    if (running === undefined) return;
    stopping = running.then(async (stop) => stop?.()).catch(() => undefined);
  };

  return {
    publish: (event) => {
      if (event.kind === "resource_updated") publish(event.uri);
    },
    subscribe: (listener) => {
      const entry: Listener = { client: requestContext.getStore()?.client ?? "", listener };
      listeners.add(entry);
      if (listeners.size === 1) startSource();
      let done = false;
      return () => {
        if (done) return;
        done = true;
        listeners.delete(entry);
        if (listeners.size === 0) stopSource();
      };
    },
    close: async () => {
      listeners.clear();
      stopSource();
      await stopping;
    },
  };
};
