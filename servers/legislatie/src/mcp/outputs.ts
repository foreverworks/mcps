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
  form: z.enum(["consolidated", "basic", "unrecorded"]).describe("consolidated: the act with its amendments worked in; basic: the text as first published; unrecorded: a copy's text whose form it did not record"),
  consolidated_on: isoDate.optional().describe("The day the consolidation was made up to, when the form is consolidated"),
  dated_on: isoDate.optional().describe("The day a copy files the text under, when its form is unrecorded: a consolidation's day, or the act's own date"),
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
      point_count: z.number().int().optional().describe("Points and passages of text it holds, when it holds some"),
      first_point: z.string().optional(),
      last_point: z.string().optional(),
    }),
  ),
  outline_total: z.number().int(),
  article_count: z.number().int(),
  first_article: z.string().optional(),
  last_article: z.string().optional(),
  point_count: z.number().int().optional().describe("Numbered points outside articles (read_points), when the act has any"),
  text_count: z.number().int().optional().describe("Passages of text outside any point and article (read_points reads them by position), when the act has any"),
  preamble: z.string().optional().describe("The text before the first article or point, its start when long (read_annex with annex \"preamble\" reads all of it)"),
  annexes: z.array(
    z.strictObject({
      index: z.number().int().describe("What read_annex takes as annex"),
      label: z.string(),
      name: z.string().optional(),
      path: z.array(z.string()).optional().describe("The divisions that hold it, when it belongs to one"),
      chars: z.number().int().describe("Length of its text"),
    }),
  ),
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
  partial: z.boolean().describe("true when no part holds every word and the hits are the ones that hold most of them"),
  count: z.number().int(),
  hits: z.array(
    z.strictObject({
      kind: z.enum(["article", "point", "text", "annex"]).describe("article: read_articles takes its number; point and text: read_points takes #position; annex: read_annex takes annex and offset"),
      number: z.string().optional().describe("The article's or the point's canonical number"),
      label: z.string(),
      heading: z.string().optional().describe("An article's heading, empty when it has none"),
      position: z.number().int().optional().describe("A point's or passage's position, which read_points takes as #12"),
      annex: z.number().int().optional().describe("The annex's number in act_outline's list, which read_annex takes"),
      offset: z.number().int().optional().describe("Where in the annex's text the matching window starts, which read_annex takes"),
      name: z.string().optional().describe("The annex's name, when it has one"),
      path: z.array(z.string()).describe("The divisions that hold it, outermost first"),
      excerpt: z.string(),
      score: z.number(),
    }),
  ),
});

export const READ_POINTS_OUTPUT = z.strictObject({
  ...ACT,
  count: z.number().int(),
  points: z.array(
    z.strictObject({
      position: z.number().int().describe("Its position among the act's points and passages, from 1: read_points takes it as #12"),
      kind: z.enum(["point", "text"]).describe("point: a numbered point; text: paragraphs outside any point"),
      number: z.string().optional().describe("Canonical number: 13, 5^1, 1.1"),
      label: z.string().optional().describe("As the act writes it: 13."),
      path: z.array(z.string()).describe("The divisions that hold it, outermost first"),
      applies_to: z.string().optional().describe("The provision its opening words name: art. 25 alin. (1) din Codul fiscal"),
      text: z.string(),
      notes: z.array(z.string()).optional().describe("Amendment notes, unless notes was false"),
      cut: z.boolean().describe("The text stops at the character limit"),
    }),
  ),
  missing: z.array(z.string()).describe("Requested points the act (or the division) does not have"),
  truncated: z.boolean().describe("A limit stopped the answer before every point asked for"),
  next_points: z.string().optional().describe("What to ask for next, when truncated, as positions"),
});

export const READ_ANNEX_OUTPUT = z.strictObject({
  ...ACT,
  annex: z.strictObject({
    index: z.number().int().describe("Its number in act_outline's list; 0 for the preamble"),
    label: z.string(),
    name: z.string().optional(),
    path: z.array(z.string()).describe("The divisions that hold it, outermost first"),
    chars: z.number().int().describe("Length of its whole text"),
  }),
  offset: z.number().int().describe("Where this page starts in the annex's text"),
  text: z.string(),
  notes: z.array(z.string()).optional().describe("Amendment notes inside the annex, with its first page, unless notes was false"),
  truncated: z.boolean().describe("The annex goes on after this page"),
  next_offset: z.number().int().optional().describe("The offset of the next page, when truncated"),
});

export const EXPORT_ACT_OUTPUT = z.strictObject({
  ...ACT,
  totals: z.strictObject({ preamble: z.boolean(), articles: z.number().int(), points: z.number().int(), annexes: z.number().int() }).describe("What the whole act holds"),
  count: z.number().int(),
  items: z.array(
    z.strictObject({
      kind: z.enum(["preamble", "article", "point", "text", "annex"]),
      label: z.string(),
      number: z.string().optional().describe("An article's or a point's canonical number"),
      heading: z.string().optional().describe("An article's heading, empty when it has none"),
      name: z.string().optional().describe("An annex's name"),
      position: z.number().int().optional().describe("A point's or passage's position (read_points' #n), or an annex's number (read_annex's annex)"),
      path: z.array(z.string()).describe("The divisions that hold it, outermost first"),
      offset: z.number().int().describe("Where this piece starts in the part's text: 0 for a whole part"),
      chars: z.number().int().describe("Length of the part's whole text"),
      text: z.string(),
      notes: z.array(z.string()).optional().describe("Amendment notes, with the part's first piece, unless notes was false"),
      continues: z.boolean().describe("The part goes on in the next page, from the offset the next page's first item gives"),
    }),
  ),
  done: z.boolean().describe("This page ends the act"),
  next_cursor: z.string().optional().describe("Pass it as cursor, with the same act, for the next page"),
});

/**
 * What the hosted server answers (registerHeld.ts): the same shapes, with the time its copy was last compared with the
 * portal where the live server has the time the page was fetched, and lists of what the copy holds.
 */
const CHECKED_AT = z.string().optional().describe("When this copy of the act was last compared with the portal, ISO 8601; left out, and the note says so, when that was not recorded");
const FETCHED = { fetched_at: true } as const;
const CHECKED = { checked_at: CHECKED_AT };

export const HELD_ACT_OUTLINE_OUTPUT = ACT_OUTLINE_OUTPUT.omit(FETCHED).extend(CHECKED);
export const HELD_READ_ARTICLES_OUTPUT = READ_ARTICLES_OUTPUT.omit(FETCHED).extend(CHECKED);
export const HELD_READ_POINTS_OUTPUT = READ_POINTS_OUTPUT.omit(FETCHED).extend(CHECKED);
export const HELD_READ_ANNEX_OUTPUT = READ_ANNEX_OUTPUT.omit(FETCHED).extend(CHECKED);
export const HELD_SEARCH_IN_ACT_OUTPUT = SEARCH_IN_ACT_OUTPUT.omit(FETCHED).extend(CHECKED);
export const HELD_EXPORT_ACT_OUTPUT = EXPORT_ACT_OUTPUT.omit(FETCHED).extend(CHECKED);

/** An act the copy holds. */
const HELD_ACT = {
  key: z.string().describe("What the other tools take as act"),
  name: z.string(),
  act: z.string().describe("The act's number: OUG nr. 44/2008"),
  doc_id: z.number().int().describe("The portal's document id of the act"),
  url: z.string().describe("The act's page on the portal"),
  consolidated_on: isoDate.optional().describe("The day the newest text held was consolidated to; left out for an act the portal has never consolidated, and when the copy does not record that the text is a consolidation"),
  dated_on: isoDate.optional().describe("The day the copy files its newest text under, when it does not record whether that text is a consolidation of that day or the act as first published"),
  newer_on_portal: isoDate.optional().describe("The portal lists a consolidation of this later day, which the copy does not hold"),
};

export const HELD_CODES_OUTPUT = z.strictObject({
  ok: z.literal(true),
  count: z.number().int(),
  codes: z.array(z.strictObject({ ...HELD_ACT, consolidations: z.number().int().describe("How many of its consolidations are held, for as_of"), oldest: isoDate.optional().describe("The oldest consolidation held; left out when none is"), aliases: z.array(z.string()).optional() })),
  checked_at: CHECKED_AT,
  note: z.string(),
});

export const HELD_SEARCH_ACTS_OUTPUT = z.strictObject({
  ok: z.literal(true),
  count: z.number().int(),
  held: z.number().int().describe("How many acts the copy holds, all of them searched"),
  acts: z.array(z.strictObject({ ...HELD_ACT, title: z.string().optional().describe("The title as the portal heads the act"), number: z.string().optional(), year: z.number().int().optional() })),
  note: z.string(),
});

export const HELD_HEALTH_OUTPUT = z.strictObject({
  ok: z.literal(true),
  source: z.string(),
  acts: z.number().int().describe("How many acts are held"),
  consolidations: z.number().int().describe("How many consolidations of them are held"),
  checked_at: CHECKED_AT,
  built_at: z.string().describe("When the copy being served was built, ISO 8601"),
  revision: z.string().describe("The dataset's revision it was built from"),
  note: z.string().optional().describe("What is wrong with the copy, when something is"),
});
