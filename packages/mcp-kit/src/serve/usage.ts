import type { AuditLine, RequestFacts } from "./guard.js";

/**
 * Usage data for a public server on Cloudflare Workers, written to an
 * Analytics Engine dataset when the Worker has one bound as `MCP_USAGE`, so
 * that someone who runs a server with no sign-in can tell whether anyone uses
 * it. No binding, no data: nothing is ever written. Node has no sink at all,
 * where the audit lines in the log are the record.
 *
 * What a point holds is decided here, in `toolCallPoint` and `initializePoint`,
 * and nowhere else: the service, its version, the tool and how its call
 * ended, and the client's product name. No address or caller id of any kind,
 * no argument, result or body, and no header but the User-Agent's first
 * product token.
 */

/** The name of the Analytics Engine binding in the Worker's `env`. */
export const USAGE_BINDING = "MCP_USAGE";

/** One data point as Analytics Engine takes it. */
export type DataPoint = {
  readonly indexes: readonly string[];
  readonly blobs: readonly (string | null)[];
  readonly doubles: readonly number[];
};

/** An Analytics Engine dataset binding, as the Worker's `env` carries it. */
export type UsageDataset = {
  readonly writeDataPoint: (point: { indexes?: string[]; blobs?: (string | null)[]; doubles?: number[] }) => void;
};

/** What a request's usage data points carry of it: the client's label, and where to write them. */
export type UsageRequest = { readonly label: string; readonly dataset: UsageDataset };

const UNKNOWN = "unknown";

/**
 * A client-chosen text as a short label: lower case, only a-z 0-9 . _ -, every
 * other run of characters one hyphen, at most `max` characters, `unknown` when
 * nothing is left or it is no text at all.
 */
export const labelOf = (text: unknown, max: number): string => {
  if (typeof text !== "string") return UNKNOWN;
  const label = text
    .slice(0, 4 * max)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, max)
    .replace(/-+$/, "");
  return label === "" ? UNKNOWN : label;
};

/** The first product token of a User-Agent (`claude-user` of `claude-user/1.0 (+https://example.com)`) as a label of at most 40 characters. */
export const clientLabelOf = (userAgent: string | null | undefined): string => labelOf(userAgent?.trim().split(/[\s/]/, 1)[0], 40);

/** What a server reports about itself in every point. */
export type PointBase = { readonly service: string; readonly version: string };

/**
 * The columns of every point, in this order for good (a query names them, so
 * a new column goes at the end):
 *
 * - index1: the service's name
 * - blob1: the event, `tool_call` or `initialize`
 * - blob2: the tool (`tool_call`)
 * - blob3: its access class (`tool_call`)
 * - blob4: how it ended (`tool_call`)
 * - blob5: the client label, from the User-Agent
 * - blob6: the client's name, from `initialize` (`initialize`)
 * - blob7: the client's version (`initialize`)
 * - blob8: the protocol version (`initialize`)
 * - blob9: the server's version
 * - double1: the call's duration in ms (`tool_call`; 0 for `initialize`)
 *
 * A column an event does not have is null.
 */
const point = (base: PointBase, blobs: readonly (string | null)[], ms: number): DataPoint => ({
  indexes: [base.service],
  blobs: [...blobs, base.version],
  doubles: [ms],
});

/** `tool_call`: from the audit line of the call, the one place its outcome and duration are measured. */
export const toolCallPoint = (base: PointBase, line: AuditLine, label: string): DataPoint =>
  point(base, ["tool_call", line.tool, line.access, line.outcome, label, null, null, null], line.ms);

/** What an `initialize` request says about the client that sends it, as labels. */
export type Hello = { readonly clientName: string; readonly clientVersion: string; readonly protocolVersion: string };

/** The `initialize` request in a JSON-RPC body (a message or a batch), or undefined when it holds none. */
export const helloOf = (body: unknown): Hello | undefined => {
  const message = (Array.isArray(body) ? (body as readonly unknown[]) : [body]).find(
    (item) => typeof item === "object" && item !== null && (item as { readonly method?: unknown }).method === "initialize",
  ) as { readonly params?: { readonly protocolVersion?: unknown; readonly clientInfo?: { readonly name?: unknown; readonly version?: unknown } | null } | null } | undefined;
  if (message === undefined) return undefined;
  const info = message.params?.clientInfo;
  return { clientName: labelOf(info?.name, 60), clientVersion: labelOf(info?.version, 60), protocolVersion: labelOf(message.params?.protocolVersion, 20) };
};

/** `initialize`: one per `initialize` request. */
export const initializePoint = (base: PointBase, hello: Hello, label: string): DataPoint =>
  point(base, ["initialize", null, null, null, label, hello.clientName, hello.clientVersion, hello.protocolVersion], 0);

/** The dataset a Worker's `env` binds as MCP_USAGE, or undefined when it binds none (or something that is not one). */
export const datasetOf = (env: Readonly<Record<string, unknown>> | undefined): UsageDataset | undefined => {
  const value = env?.[USAGE_BINDING];
  return typeof (value as Partial<UsageDataset> | null | undefined)?.writeDataPoint === "function" ? (value as UsageDataset) : undefined;
};

/** What a Worker hands its guard and its request path to report usage. */
export type Usage = {
  /** The facts of one request that its points carry, when the Worker's `env` binds the dataset; undefined (nothing is written) when it does not. */
  readonly requestOf: (env: Readonly<Record<string, unknown>> | undefined, userAgent: string | null | undefined) => UsageRequest | undefined;
  /** The guard's `onAudit`: writes one tool call. */
  readonly toolCall: (line: AuditLine, request: RequestFacts | undefined) => void;
  /** Writes the `initialize` request in a parsed body, if it holds one. */
  readonly initialize: (body: unknown, request: UsageRequest | undefined) => void;
};

export type UsageOptions = PointBase & {
  /** Where the one line about a failed write goes (the audit log's). */
  readonly log: (line: string) => void;
};

/**
 * The reporter. `writeDataPoint` is synchronous and returns nothing, so there
 * is nothing to wait for and nothing to keep alive after the answer. One that
 * throws is dropped and says so once for the life of the isolate: the answer
 * is never affected.
 */
export const makeUsage = (options: UsageOptions): Usage => {
  const told = { once: false };
  const write = (request: UsageRequest | undefined, make: (label: string) => DataPoint): void => {
    if (request === undefined) return;
    try {
      const { indexes, blobs, doubles } = make(request.label);
      request.dataset.writeDataPoint({ indexes: [...indexes], blobs: [...blobs], doubles: [...doubles] });
    } catch (error: unknown) {
      if (told.once) return;
      told.once = true;
      try {
        options.log(`${options.service}: writing to ${USAGE_BINDING} failed (${error instanceof Error ? `${error.name}: ${error.message}` : "error"}); further failures are not reported`);
      } catch {
        // Saying so is best effort too: the answer is never affected.
      }
    }
  };
  return {
    requestOf: (env, userAgent) => {
      const dataset = datasetOf(env);
      return dataset === undefined ? undefined : { label: clientLabelOf(userAgent), dataset };
    },
    toolCall: (line, request) => write(request?.usage, (label) => toolCallPoint(options, line, label)),
    initialize: (body, request) => {
      const hello = helloOf(body);
      if (hello !== undefined) write(request, (label) => initializePoint(options, hello, label));
    },
  };
};
