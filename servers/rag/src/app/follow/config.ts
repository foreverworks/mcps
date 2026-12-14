import { z } from "zod";

import { configError, fail } from "../../domain/errors.js";
import type { Follow } from "../../domain/follow.js";
import { PROVIDERS, type Provider } from "../../domain/provider.js";
import { COLLECTION_NAME } from "../usecases/collections.js";

/**
 * One follow as configured: where it reads, where it writes, and what to make the collection with when it is
 * missing. `sourceRootIgnored` is a source_root the file still names, which nothing uses since a note is stored
 * under its own reference: accepted for one release, and health says so.
 */
export type FollowSpec = Follow & { readonly description?: string; readonly embeddingProvider?: Provider; readonly sourceRootIgnored?: string };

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
  source_root: z.string().trim().min(1).optional(),
  description: z.string().max(500).optional(),
  embedding_provider: z.enum(PROVIDERS).optional(),
});

const Shape = z.strictObject({
  url: z.string().trim().min(1),
  token_file: z.string().trim().min(1),
  reconcile_minutes: z.number().int().min(1).max(10_080).default(DEFAULT_RECONCILE_MINUTES),
  follows: z.array(Entry).min(1, "name at least one follow"),
});

/** Two prefixes of one layer, one inside the other ("" is the whole layer). */
const nested = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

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
  const follows = given.follows.map(
    (entry): FollowSpec => ({
      layer: entry.layer,
      prefix: entry.prefix,
      recursive: entry.recursive,
      collection: entry.collection,
      ...(entry.source_root === undefined ? {} : { sourceRootIgnored: entry.source_root }),
      ...(entry.description === undefined ? {} : { description: entry.description }),
      ...(entry.embedding_provider === undefined ? {} : { embeddingProvider: entry.embedding_provider }),
    }),
  );
  // One collection's notes of a folder belong to the follow that writes them: two follows that share a
  // collection, a layer and a folder would each remove what the other wrote.
  follows.forEach((a, i) =>
    follows.slice(i + 1).forEach((b) => {
      if (a.collection === b.collection && a.layer === b.layer && nested(a.prefix, b.prefix))
        bad(`two follows write layer ${a.layer}'s notes under "${a.prefix}" and "${b.prefix}", one inside the other, to collection "${a.collection}": give each its own folder, or each its own collection`);
    }),
  );
  return { url: url.href.replace(/\/+$/u, ""), tokenFile: given.token_file, reconcileMinutes: given.reconcile_minutes, follows };
};

/** The host of the notes server, which MCP_EGRESS_ALLOW must list when it is set. */
export const feedHost = (config: Pick<FollowConfig, "url">): string => new URL(config.url).hostname.replace(/^\[|\]$/gu, "");
