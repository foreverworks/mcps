/**
 * The limits an HTTP server puts on its callers, as data and pure functions.
 *
 * A runaway agent loop is the realistic threat, not an attacker: one session
 * that calls a tool in a tight loop would otherwise spend a shared API quota
 * (Oblio allows 30 document calls per 100 s for the whole account) for every
 * other session sharing the server. So each CLIENT, the label of the token it
 * presented, has its own bucket. A public server has no tokens, so there each
 * caller's address has one (serve/public.ts).
 */

export type Limits = {
  /** Largest request body accepted, in bytes. */
  readonly maxBodyBytes: number;
  /** Longest a request may run before the server answers 504 for it. */
  readonly timeoutMs: number;
  /** Sustained requests per second, per client. */
  readonly ratePerSec: number;
  /** Requests a client may make at once after a quiet spell. */
  readonly burst: number;
};

/**
 * Generous on purpose. Many sessions can share ONE client label (one token), so
 * the rate is all of theirs together. The burst is what a crowd of them needs
 * when they connect at once: a client connecting sends about six requests
 * (initialize, its notification, and the lists of tools, prompts and
 * resources), and when a server restarts every session using its token
 * reconnects within seconds. A burst of 200 refused a few dozen sessions
 * reconnecting together after a redeploy with 429s, and a client refused while it
 * connects shows the server as failed until it is reconnected by hand. The
 * sustained rate is what holds a runaway loop, so it stays at 20 a second. The
 * timeout leaves room for the slowest legitimate call, a first export of a long
 * order history, which can take several minutes.
 */
export const DEFAULT_LIMITS: Limits = { maxBodyBytes: 4 * 1024 * 1024, timeoutMs: 900_000, ratePerSec: 20, burst: 2000 };

const positive = (raw: string | undefined, name: string): number | undefined => {
  const value = raw?.trim();
  if (!value) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} "${value}" is not a positive number`);
  return parsed;
};

/** MCP_HTTP_MAX_BODY (bytes), MCP_HTTP_TIMEOUT_MS, MCP_HTTP_RATE ("<per second>/<burst>"). */
export const limitsFrom = (env: NodeJS.ProcessEnv): Limits => {
  const [rate, burst] = (env["MCP_HTTP_RATE"] ?? "").split("/");
  return {
    maxBodyBytes: positive(env["MCP_HTTP_MAX_BODY"], "MCP_HTTP_MAX_BODY") ?? DEFAULT_LIMITS.maxBodyBytes,
    timeoutMs: positive(env["MCP_HTTP_TIMEOUT_MS"], "MCP_HTTP_TIMEOUT_MS") ?? DEFAULT_LIMITS.timeoutMs,
    ratePerSec: positive(rate, "MCP_HTTP_RATE") ?? DEFAULT_LIMITS.ratePerSec,
    burst: positive(burst, "MCP_HTTP_RATE burst") ?? DEFAULT_LIMITS.burst,
  };
};

/**
 * MCP_HTTP_SHARED_RATE ("<per second>/<burst>"): the rate of each shared range
 * on a public server, for all its callers together (MCP_HTTP_SHARED_EGRESS,
 * serve/public.ts). Unset, it is the default rate: a platform's users are many
 * people, so they get what a token shared by many sessions gets, not one
 * address's share.
 */
export const sharedRateFrom = (env: NodeJS.ProcessEnv): Pick<Limits, "ratePerSec" | "burst"> => {
  const [rate, burst] = (env["MCP_HTTP_SHARED_RATE"] ?? "").split("/");
  return {
    ratePerSec: positive(rate, "MCP_HTTP_SHARED_RATE") ?? DEFAULT_LIMITS.ratePerSec,
    burst: positive(burst, "MCP_HTTP_SHARED_RATE burst") ?? DEFAULT_LIMITS.burst,
  };
};

export type Bucket = { readonly tokens: number; readonly at: number };

/**
 * One token bucket step: refill for the time since `at`, then spend one if
 * there is one. Returns the new bucket and, when refused, how many seconds
 * until a token is back (the Retry-After).
 */
export const take = (
  bucket: Bucket | undefined,
  nowMs: number,
  { ratePerSec, burst }: Pick<Limits, "ratePerSec" | "burst">,
): { readonly bucket: Bucket; readonly allowed: boolean; readonly retryAfterSec: number } => {
  const start = bucket ?? { tokens: burst, at: nowMs };
  const refilled = Math.min(burst, start.tokens + ((nowMs - start.at) / 1000) * ratePerSec);
  return refilled >= 1
    ? { bucket: { tokens: refilled - 1, at: nowMs }, allowed: true, retryAfterSec: 0 }
    : { bucket: { tokens: refilled, at: nowMs }, allowed: false, retryAfterSec: Math.max(1, Math.ceil((1 - refilled) / ratePerSec)) };
};

/**
 * Whether a bucket has refilled to the brim by `nowMs`. It then holds what a
 * caller never seen before starts with, so forgetting it changes nothing.
 */
export const isFull = (bucket: Bucket, nowMs: number, { ratePerSec, burst }: Pick<Limits, "ratePerSec" | "burst">): boolean =>
  bucket.tokens + ((nowMs - bucket.at) / 1000) * ratePerSec >= burst;

/**
 * The most callers whose buckets are kept at once. On a public server the
 * callers are addresses, which anyone can bring by the thousand. A bucket
 * keyed by an IPv6 /64 holds about 230 bytes of heap, so this is about 2.3 MB at worst; and at the
 * default rate a bucket is full again, and forgotten, 100 s after its caller's
 * last request.
 */
export const MAX_CALLERS = 10_000;

/**
 * One request from `caller`, against the buckets of every caller: `take` on
 * the caller's own, then what memory needs. The map is the state, kept in the
 * order callers were last seen, and this is the one function that changes it.
 *
 * From the quiet end, a bucket that is full is dropped, which changes nothing
 * (isFull). When the map is still at `maxCallers`, the quietest caller is
 * forgotten even though its bucket is not full: that many distinct callers
 * within seconds is a flood the proxy in front must answer, and forgetting
 * costs that one caller a fresh burst, where keeping it would cost memory
 * without bound. A bucket is dropped once at most, so on average a request
 * costs the same however many callers there are.
 */
export const admit = (
  buckets: Map<string, Bucket>,
  caller: string,
  nowMs: number,
  limits: Pick<Limits, "ratePerSec" | "burst">,
  maxCallers: number = MAX_CALLERS,
): { readonly allowed: boolean; readonly retryAfterSec: number } => {
  const step = take(buckets.get(caller), nowMs, limits);
  buckets.delete(caller);
  for (const [key, bucket] of buckets) {
    if (buckets.size < maxCallers && !isFull(bucket, nowMs, limits)) break;
    buckets.delete(key);
  }
  buckets.set(caller, step.bucket);
  return { allowed: step.allowed, retryAfterSec: step.retryAfterSec };
};

/** A host as a list names it: lower case, no final dot, and an IPv6 address without the brackets a URL puts around it. Pure. */
const bare = (host: string): string => host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");

/**
 * Whether a host may be reached. Patterns are exact hostnames or `*.` suffixes
 * (`*.googleapis.com` matches `gmail.googleapis.com`, not `googleapis.com`). An
 * IPv6 address matches with or without brackets, as a URL's hostname has them
 * and `MCP_EGRESS_ALLOW` names it without.
 */
export const hostAllowed = (host: string, patterns: readonly string[]): boolean => {
  const h = bare(host);
  return patterns.some((p) => {
    const pattern = bare(p);
    return pattern.startsWith("*.") ? h.endsWith(pattern.slice(1)) : h === pattern;
  });
};

/** MCP_EGRESS_ALLOW: comma-separated host patterns; unset means no in-process limit. */
export const egressFrom = (env: NodeJS.ProcessEnv): readonly string[] | undefined => {
  const raw = env["MCP_EGRESS_ALLOW"]?.trim();
  return raw ? raw.split(",").map((p) => p.trim()).filter((p) => p.length > 0) : undefined;
};

/** The bucket a caller's request counts against: its own, a shared range's (`shared`), or none for an unmetered token (`unmetered`). */
export type Metered = { readonly bucket: string; readonly shared?: true; readonly unmetered?: true };

/** A request let through, as admit answers one. */
const ALLOWED = { allowed: true, retryAfterSec: 0 } as const;

/**
 * Step 5 of a request (serve/gate.ts), in memory: every caller's bucket at
 * `limits`, and each shared range's at `sharedLimits`, kept apart, since admit
 * forgets a bucket by the rate of its map. A caller with an unmetered token
 * (serve/unmetered.ts) takes from no bucket. The state is this closure's: one
 * per Node listener, and one per Worker isolate, which on Workers is why
 * Cloudflare's Rate Limiting bindings take its place when they are there
 * (worker.ts).
 */
export const makeAdmission = (
  limits: Pick<Limits, "ratePerSec" | "burst">,
  sharedLimits: Pick<Limits, "ratePerSec" | "burst"> = limits,
  now: () => number = Date.now,
): ((caller: Metered) => { readonly allowed: boolean; readonly retryAfterSec: number }) => {
  const buckets = new Map<string, Bucket>();
  const sharedBuckets = new Map<string, Bucket>();
  return (caller) => {
    if (caller.unmetered === true) return ALLOWED;
    return caller.shared === true ? admit(sharedBuckets, caller.bucket, now(), sharedLimits) : admit(buckets, caller.bucket, now(), limits);
  };
};
