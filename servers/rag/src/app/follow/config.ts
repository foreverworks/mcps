import { posix } from "node:path";

import { z } from "zod";

import { configError, fail } from "../../domain/errors.js";
import type { Follow } from "../../domain/follow.js";
import { PROVIDERS, type Provider } from "../../domain/provider.js";
import { COLLECTION_NAME } from "../usecases/collections.js";

/** One follow as configured: where it reads, where it writes, and what to make the collection with when it is missing. */
export type FollowSpec = Follow & { readonly description?: string; readonly embeddingProvider?: Provider };

export type FollowConfig = {
  /** The notes server's MCP endpoint; its change feed is at `<url>/events`. */
  readonly url: string;
  readonly tokenFile: string;
  readonly reconcileMinutes: number;
  readonly follows: readonly FollowSpec[];
};

export const DEFAULT_RECONCILE_MINUTES = 60;

const Entry = z.strictObject({
  layer: z.string().trim().min(1).regex(/^[^:/\s]+$/u, "a layer name has no ':', '/' or space"),
  prefix: z
    .string()
    .default("")
    .refine((p) => p === "" || (p.endsWith("/") && !p.startsWith("/") && !p.split("/").includes("..")), "empty for the whole layer, else a folder that ends in / (memory/)"),
  recursive: z.boolean().default(true),
  collection: z.string().trim().regex(COLLECTION_NAME, "lowercase letters, digits, - and _, at most 63, starting with a letter or digit"),
  source_root: z.string().trim().min(1),
  description: z.string().max(500).optional(),
  embedding_provider: z.enum(PROVIDERS).optional(),
});

const Shape = z.strictObject({
  url: z.string().trim().min(1),
  token_file: z.string().trim().min(1),
  reconcile_minutes: z.number().int().min(1).max(10_080).default(DEFAULT_RECONCILE_MINUTES),
  follows: z.array(Entry).min(1, "name at least one follow"),
});

/** A folder as sources are rooted at it: absolute, normalised, no trailing slash. */
const rootOf = (text: string): string | undefined => {
  if (!text.startsWith("/")) return undefined;
  const normal = posix.normalize(text).replace(/\/+$/u, "");
  return normal === "" ? undefined : normal;
};

const nested = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/**
 * RAG_FOLLOW_FILE's text as a configuration, or a `config` failure that names what is wrong, so a server given a
 * bad file stops at start instead of following nothing. The feed address is kept as written but for a trailing
 * slash, and is what a cursor is stored under.
 */
export const parseFollowConfig = (text: string, variable = "RAG_FOLLOW_FILE"): FollowConfig => {
  const bad = (why: string): never => fail(configError(`${variable} cannot be used: ${why}`, variable));
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return bad("it is not JSON");
  }
  const parsed = Shape.safeParse(raw);
  if (!parsed.success) return bad(parsed.error.issues.map((i) => `${i.path.length === 0 ? "the file" : i.path.join(".")}: ${i.message}`).join("; "));
  const given = parsed.data;
  let url: URL;
  try {
    url = new URL(given.url);
  } catch {
    return bad(`url "${given.url}" is not a URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return bad(`url "${given.url}" is not an http or https address: it is the notes server's MCP endpoint, such as http://notes.example.com:8525/mcp`);
  const follows = given.follows.map((entry, i): FollowSpec => {
    const sourceRoot = rootOf(entry.source_root);
    if (sourceRoot === undefined) return bad(`follows.${i}.source_root "${entry.source_root}" is not an absolute folder below /`);
    return {
      layer: entry.layer,
      prefix: entry.prefix,
      recursive: entry.recursive,
      collection: entry.collection,
      sourceRoot,
      ...(entry.description === undefined ? {} : { description: entry.description }),
      ...(entry.embedding_provider === undefined ? {} : { embeddingProvider: entry.embedding_provider }),
    };
  });
  // One collection's documents under a root belong to the follow that writes there: two follows that share a
  // collection and a folder would each remove what the other wrote.
  follows.forEach((a, i) =>
    follows.slice(i + 1).forEach((b) => {
      if (a.collection === b.collection && nested(a.sourceRoot, b.sourceRoot))
        bad(`two follows write to collection "${a.collection}" under ${a.sourceRoot} and ${b.sourceRoot}, one inside the other: give each its own source_root, or each its own collection`);
    }),
  );
  return { url: url.href.replace(/\/+$/u, ""), tokenFile: given.token_file, reconcileMinutes: given.reconcile_minutes, follows };
};

/** The host of the notes server, which MCP_EGRESS_ALLOW must list when it is set. */
export const feedHost = (config: Pick<FollowConfig, "url">): string => new URL(config.url).hostname.replace(/^\[|\]$/gu, "");
