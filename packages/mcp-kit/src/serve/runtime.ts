import { createMcpHandler, type Icon, type McpHttpHandler, McpServer, type ProtocolEra, type ServerEventBus } from "@modelcontextprotocol/server";

import type { HandedBack } from "../handedBack.js";
import { unclassified, type ToolPolicy } from "../policy.js";
import { type GuardSettings, hasClientCeiling } from "./confirm.js";
import { guard, registeredNames, type ServerVocabulary } from "./guard.js";
import { toolIconsOf, type Product } from "./icons.js";
import type { Live } from "./live.js";
import type { OwnFiles } from "./ownFiles.js";
import { checkPublic, PUBLIC_CLIENT, PUBLIC_UNMETERED_CLIENT } from "./public.js";
import { makeUsage, type Usage } from "./usage.js";

/**
 * What a server is, whatever runs it: the options it is served with, the
 * checks it must pass before anything listens, and the McpServer built fresh
 * for each request or connection. serve.ts runs it on Node (stdio or HTTP),
 * worker.ts on Cloudflare Workers; neither has a copy of any of this.
 */

export type ServeOptions = {
  readonly name: string;
  readonly version: string;
  /** What the server tells a client about itself at initialize (MCP "instructions"). */
  readonly instructions?: string;
  /** A person's name for the server, its home page and its icon, at initialize: `...packageIdentity(import.meta.url)`. */
  readonly title?: string;
  readonly websiteUrl?: string;
  readonly icons?: readonly Icon[];
  /**
   * For a server that serves several products (google: Gmail, Calendar, ...):
   * each product's icon on its tools in tools/list, as GitHub's server does
   * per toolset. A product's tools are its part of the policy.
   */
  readonly products?: readonly Product[];
  /**
   * Puts every tool on a fresh server: once over stdio, once PER REQUEST over
   * HTTP. Build the dependencies before calling `serve` and close over them, so
   * what a request pays for is registration and nothing else.
   */
  readonly register: (server: McpServer) => void;
  /** Every tool `register` registers, classified. Startup fails on a gap either way. */
  readonly policy: ToolPolicy;
  readonly env?: NodeJS.ProcessEnv;
  /** Replaces the ceiling and confirmation read from the environment (MCP_MAX_ACCESS, MCP_CONFIRM; tests). */
  readonly settings?: GuardSettings;
  /** Where audit lines go; stderr (the journal) by default. */
  readonly log?: (line: string) => void;
  /** The server's failures and remedies, for a money rule's `resolve` that fails before the tool runs (guard.ts). */
  readonly vocabulary?: ServerVocabulary;
  /**
   * Why this server, as it is configured, must not be served to anyone with no
   * sign-in (MCP_HTTP_PUBLIC_HOSTS), or undefined when it may: for a server
   * whose tools reach an account or a key of the operator's, which a `read`
   * ceiling does not make public data. A public listener refuses to start with
   * it set, and the refusal says this, in place of the hint that a ceiling
   * would do (serve/public.ts).
   */
  readonly publicRefusal?: string | undefined;
  /**
   * GET routes and resource updates beside the one POST route, for a server whose clients want to hear of a
   * change (serve/live.ts). Over HTTP only; absent, nothing changes. A server with `updates` must register the
   * resources a client would subscribe to, which `resources/list` and `resources/read` then answer.
   */
  readonly live?: Live;
};

export type Runtime = {
  readonly options: ServeOptions;
  readonly toolIcons: ReadonlyMap<string, readonly Icon[]>;
  readonly settings: GuardSettings;
  readonly log: (line: string) => void;
  /** Whether a 2026-07-28 server built for this runtime tells of resource updates: set by the HTTP listener that serves them (serve/live.ts), never over stdio or on a Worker. */
  readonly pushesUpdates?: boolean;
  /** Usage data points (serve/usage.ts), on a Worker. */
  readonly usage?: Usage;
};

/** What a call approved at the last moment still has to run in, beyond the approval wait. */
export const APPROVAL_MARGIN_MS = 120_000;

/** Refuse to start with a policy that does not match what is registered. */
export const checkPolicy = (name: string, register: (server: McpServer) => void, policy: ToolPolicy): void => {
  const registered = registeredNames(register);
  const missing = unclassified(policy, registered);
  const stale = Object.keys(policy).filter((tool) => !registered.includes(tool));
  if (missing.length > 0) throw new Error(`${name}: tools missing from the policy: ${missing.join(", ")}`);
  if (stale.length > 0) throw new Error(`${name}: the policy names tools nobody registers: ${stale.join(", ")}`);
};

/**
 * Refuse to serve to anyone with no sign-in a server that must not be
 * (`publicRefusal`), or one that could do anything but read, as `public` or,
 * with unmetered tokens, as `public-unmetered` (serve/public.ts).
 */
export const checkPublicServer = (options: ServeOptions, settings: GuardSettings, unmetered: boolean): void => {
  if (options.publicRefusal !== undefined) throw new Error(`${options.name}: MCP_HTTP_PUBLIC_HOSTS serves this server with no sign-in, so anyone can call it, and ${options.publicRefusal}`);
  checkPublic(options.name, options.policy, settings, unmetered ? [PUBLIC_CLIENT, PUBLIC_UNMETERED_CLIENT] : [PUBLIC_CLIENT]);
};

/** A call that waits for an approval must outlive the wait, or the listener answers 504 while a person may still say yes. */
export const checkApprovalsTime = (name: string, settings: GuardSettings, timeoutMs: number): void => {
  if (settings.approvals !== undefined && settings.approvals.timeoutSec * 1000 + APPROVAL_MARGIN_MS > timeoutMs) {
    throw new Error(
      `${name}: MCP_APPROVALS_TIMEOUT_S (${settings.approvals.timeoutSec} s) leaves a call no time to run within MCP_HTTP_TIMEOUT_MS (${timeoutMs} ms); lower the first or raise the second by ${APPROVAL_MARGIN_MS / 1000} s more`,
    );
  }
};

/**
 * The runtime a server's requests share: its options, its tools' product icons, the guard's settings and where audit lines go.
 * `reportUsage` (a Worker's) adds the usage data points of serve/usage.ts, which are written only for a request whose Worker binds a dataset.
 */
export const runtimeOf = (options: ServeOptions, settings: GuardSettings, reportUsage = false): Runtime => {
  const log = options.log ?? ((line: string) => console.error(line));
  return {
    options,
    toolIcons: toolIconsOf(options.name, options.policy, options.products ?? []),
    settings,
    log,
    ...(reportUsage ? { usage: makeUsage({ service: options.name, version: options.version, log }) } : {}),
  };
};

/**
 * A server for one protocol generation (`era`: 2025-11-25 and before is
 * `legacy`, 2026-07-28 `modern`) on one transport, with every tool registered
 * through the guard. Whether the guard can put a question to the person at the
 * client in the middle of a call (a confirmation, a link to open) follows from
 * both: over stdio always (2025's server-to-client request, which the SDK
 * makes of the 2026 shape), and over HTTP only in 2026-07-28, where the
 * question is the call's own result and the client retries with the answer;
 * the stateless HTTP transport cannot carry a 2025 request back.
 */
export const fresh = ({ options, toolIcons, settings, log, usage, pushesUpdates }: Runtime, era: ProtocolEra, transport: "stdio" | "http", ownFiles?: OwnFiles): McpServer => {
  const info = {
    name: options.name,
    version: options.version,
    ...(options.title === undefined ? {} : { title: options.title }),
    ...(options.websiteUrl === undefined ? {} : { websiteUrl: options.websiteUrl }),
    ...(options.icons === undefined ? {} : { icons: [...options.icons] }),
  };
  const server = new McpServer(info, options.instructions ? { instructions: options.instructions } : {});
  const midCall = transport === "stdio" || era === "modern";
  // Only a modern client's `subscriptions/listen` can be served by a server that keeps no session, so only it is told it may subscribe.
  if (pushesUpdates === true && era === "modern") server.server.registerCapabilities({ resources: { subscribe: true } });
  options.register(
    guard(server, {
      service: options.name,
      policy: options.policy,
      settings,
      log,
      ...(usage === undefined ? {} : { onAudit: usage.toolCall }),
      midCall,
      icons: toolIcons,
      ...(options.vocabulary === undefined ? {} : { vocabulary: options.vocabulary }),
      ...(ownFiles === undefined ? {} : { handedBack: (client: string, files: ReadonlyMap<string, HandedBack>) => (hasClientCeiling(settings, client) ? ownFiles.record(client, files) : undefined) }),
    }),
  );
  return server;
};

/**
 * The SDK's handler for 2026-07-28 requests over HTTP, building a fresh server
 * for each; 2025 requests never reach it (`legacy: "reject"`), since the
 * caller routes them to a stateless transport of its runtime's kind
 * (serve/gate.ts, dispatchOf).
 */
export const modernHandler = (runtime: Runtime, maxBodyBytes: number, onerror: (error: Error) => void, ownFiles?: OwnFiles, bus?: ServerEventBus): McpHttpHandler =>
  createMcpHandler(({ era }) => fresh(runtime, era, "http", ownFiles), { legacy: "reject", onerror, maxRequestBodySize: maxBodyBytes, ...(bus === undefined ? {} : { bus }) });
