import { z } from "zod";

/**
 * What each tool answers, as MCP output schemas: a client gets the result as
 * typed structured content beside the JSON text, and the guard fails a result
 * that does not match (packages/mcp-kit, serve/guard.ts). The controllers
 * declare their results as these types (the kit's OutputOf), so a use case
 * that stops filling a field fails the typecheck.
 */

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** What every answer about an act's text carries. */
const ACT = {
  ok: z.literal(true),
  doc_id: z.number().int().describe("The portal's document id of the page read"),
  title: z.string(),
  url: z.string().describe("The page read on the portal"),
  form: z.enum(["consolidated", "basic"]).describe("consolidated: the act with its amendments worked in; basic: the text as first published"),
  consolidated_on: isoDate.optional().describe("The day the consolidation was made up to, when the form is consolidated"),
  as_of: isoDate.optional().describe("The day asked for, when as_of was given"),
  fetched_at: z.string().describe("When the portal's page was fetched, ISO 8601"),
  authentic_text: z.string(),
  note: z.string().optional(),
};

export const HEALTH_OUTPUT = z.strictObject({
  ok: z.literal(true),
  source: z.string(),
  search_service: z.literal("answering"),
  took_ms: z.number().int(),
  codes: z.number().int().describe("How many codes are known by name"),
});

export const CODES_OUTPUT = z.strictObject({
  ok: z.literal(true),
  count: z.number().int(),
  codes: z.array(z.strictObject({ key: z.string(), name: z.string(), act: z.string(), doc_id: z.number().int(), url: z.string(), aliases: z.array(z.string()) })),
  note: z.string(),
});

export const SEARCH_ACTS_OUTPUT = z.strictObject({
  ok: z.literal(true),
  page: z.number().int(),
  count: z.number().int().describe("Acts on this page after the type filter"),
  acts: z.array(
    z.strictObject({
      doc_id: z.number().int(),
      type: z.string(),
      number: z.string(),
      title: z.string(),
      issuer: z.string(),
      publication: z.string(),
      year: z.number().int().optional().describe("The year the act is dated, read from its title"),
      in_force_from: isoDate.optional(),
      url: z.string(),
    }),
  ),
  maybe_more: z.boolean().describe("The portal's page was full, so a next page may hold more"),
  note: z.string(),
});

export const ACT_OUTLINE_OUTPUT = z.strictObject({
  ...ACT,
  versions: z.array(z.strictObject({ doc_id: z.number().int(), consolidated_on: isoDate })).describe("The newest consolidations, newest first"),
  versions_total: z.number().int(),
  outline: z.array(
    z.strictObject({
      kind: z.string(),
      label: z.string(),
      name: z.string().optional(),
      depth: z.number().int(),
      first_article: z.string().optional(),
      last_article: z.string().optional(),
    }),
  ),
  outline_total: z.number().int(),
  article_count: z.number().int(),
  first_article: z.string().optional(),
  last_article: z.string().optional(),
  preamble_chars: z.number().int().describe("Length of the text before the first article"),
  annexes: z.array(z.string()),
  annexes_total: z.number().int(),
});

export const READ_ARTICLES_OUTPUT = z.strictObject({
  ...ACT,
  count: z.number().int(),
  articles: z.array(
    z.strictObject({
      number: z.string().describe("Canonical number: 6, 6^1"),
      label: z.string(),
      heading: z.string().describe("Empty when the article has none"),
      path: z.array(z.string()).describe("The divisions that hold it, outermost first"),
      text: z.string(),
      notes: z.array(z.string()).optional().describe("Amendment notes, unless notes was false"),
      requested: z.boolean().describe("false for a neighbour"),
      cut: z.boolean().describe("The text stops at the character limit"),
    }),
  ),
  missing: z.array(z.string()).describe("Requested numbers the act does not have"),
  truncated: z.boolean().describe("A limit stopped the answer before every article asked for"),
  next_articles: z.string().optional().describe("What to ask for next, when truncated"),
});

export const SEARCH_IN_ACT_OUTPUT = z.strictObject({
  ...ACT,
  query: z.string(),
  partial: z.boolean().describe("true when no article holds every word and the hits are the ones that hold most of them"),
  count: z.number().int(),
  hits: z.array(z.strictObject({ number: z.string(), label: z.string(), heading: z.string(), path: z.array(z.string()), excerpt: z.string(), score: z.number() })),
});
