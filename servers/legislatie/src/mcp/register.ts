import { isIsoDate, type McpServer, type OutputOf } from "@foreverworks/mcp-kit";
import { z } from "zod";

import type { Documents } from "../app/documents.js";
import type { Deps } from "../app/ports.js";
import { codes } from "../app/usecases/codes.js";
import { exportAct, MAX_EXPORT_CHARS, MAX_EXPORT_ITEMS } from "../app/usecases/exportAct.js";
import { health } from "../app/usecases/health.js";
import { actOutline, MAX_ANNEXES, MAX_DIVISIONS, MAX_VERSIONS } from "../app/usecases/outline.js";
import { MAX_ANNEX_CHARS, readAnnex } from "../app/usecases/readAnnex.js";
import { MAX_ARTICLES, MAX_CHARS, readArticles } from "../app/usecases/readArticles.js";
import { MAX_POINT_CHARS, MAX_POINTS, readPoints } from "../app/usecases/readPoints.js";
import { PAGE_SIZE, searchActs } from "../app/usecases/searchActs.js";
import { DEFAULT_HITS, MAX_HITS, searchInAct } from "../app/usecases/searchInAct.js";
import { handled } from "./envelope.js";
import { ACT_OUTLINE_OUTPUT, CODES_OUTPUT, EXPORT_ACT_OUTPUT, HEALTH_OUTPUT, READ_ANNEX_OUTPUT, READ_ARTICLES_OUTPUT, READ_POINTS_OUTPUT, SEARCH_ACTS_OUTPUT, SEARCH_IN_ACT_OUTPUT } from "./outputs.js";

const act = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .describe('The act: a code\'s key or name from `codes` ("cod-fiscal"), a portal document id ("171282"), or a link to its page on legislatie.just.ro.');
const asOf = z
  .string()
  .trim()
  .refine(isIsoDate, { message: "a calendar date, YYYY-MM-DD" })
  .optional()
  .describe("A day, YYYY-MM-DD: read the consolidation that was in force on it instead of the latest one. A day before the oldest consolidation is refused, and the answer names that date.");
const fresh = z.boolean().optional().describe("true: fetch the page from the portal again instead of using the copy this server keeps for a few hours. Use it when an amendment was published today. It fails, and answers the portal's error, when the portal does not answer: it never falls back to the kept copy.");

const division = z
  .string()
  .trim()
  .max(300)
  .optional()
  .describe('A division, by the labels act_outline gives, outer to inner joined by ">": "Titlul II", "Titlul II > Capitolul II > Secţiunea a 5-a". Case, diacritics, "nr." and roman or arabic numbers are ignored ("titlul 2").');

const AUTHENTIC = "Every answer about an act says which form it read, the date that form was consolidated to and when it was fetched, and that only the text published in Monitorul Oficial is authentic.";

/** The whole tool surface. */
export const registerAll = (server: McpServer, deps: Deps, documents: Documents): void => {
  server.registerTool(
    "health",
    {
      title: "Health",
      description:
        "Checks that the Portal Legislativ's search service answers, and how long it took. If it does not, the answer carries what the portal said. The portal refuses some networks (it dropped every connection from GitHub's hosted runners in the US when tested): a server running on one of them cannot read the portal until it runs somewhere else or goes through a proxy.",
      inputSchema: {},
      outputSchema: HEALTH_OUTPUT,
    },
    handled((): Promise<OutputOf<typeof HEALTH_OUTPUT>> => health(deps)),
  );

  server.registerTool(
    "codes",
    {
      title: "Codes known by name",
      description:
        "The codes this server knows by name (Codul fiscal, Codul civil and the others): the key to pass as `act`, the act that carries each, its portal document id and page, and the other names that find it. Reads nothing from the portal. Any other act is reached by its document id, which search_acts finds.",
      inputSchema: {},
      outputSchema: CODES_OUTPUT,
    },
    handled((): Promise<OutputOf<typeof CODES_OUTPUT>> => Promise.resolve(codes())),
  );

  server.registerTool(
    "search_acts",
    {
      title: "Search acts",
      description:
        "Finds acts on the Portal Legislativ by words of the title, words of the text, the act's number or its year; give at least one. Each act comes with its type, number, title, issuer, where it was published, the day it came into force and its document id, which the other tools take as `act`. " +
        `The portal answers at most ${PAGE_SIZE} acts a page: ask page 1, 2, ... for more (pages count from 0). A \`type\` filter and \`year\` keep, from the page the portal returned, the acts of that type (\`lege\`, \`hotarare\`, \`ordonanta de urgenta\`) and of that year, so they can leave a page short: go by maybe_more, not by count.`,
      inputSchema: {
        title: z.string().trim().max(200).optional().describe("Words of the act's title: \"codul fiscal\", \"protectia datelor\"."),
        text: z.string().trim().max(200).optional().describe("Words that appear in the act's text."),
        number: z.string().trim().max(20).optional().describe("The act's number, e.g. \"227\" for Law 227/2015."),
        year: z.number().int().min(1800).max(2100).optional().describe("The year the act is dated (an exact filter: the portal itself only takes a starting year and also returns later ones, which are dropped from the page and counted in the note)."),
        type: z.string().trim().max(60).optional().describe("Keep only acts of this type; case and diacritics are ignored."),
        page: z.number().int().min(0).max(1000).default(0).describe("The page of results, from 0."),
      },
      outputSchema: SEARCH_ACTS_OUTPUT,
    },
    handled(
      (a): Promise<OutputOf<typeof SEARCH_ACTS_OUTPUT>> =>
        searchActs(deps, { title: a.title, text: a.text, number: a.number, year: a.year, type: a.type, page: a.page }),
    ),
  );

  server.registerTool(
    "act_outline",
    {
      title: "Outline of an act",
      description:
        "The shape of an act, before reading it: its divisions (books, titles, chapters, sections) each with the first and last article it holds, or the points (an act written in numbered points, such as the Normele metodologice of the Codul fiscal), how many articles and points it has, the start of its preamble, its annexes with their numbers and sizes, and the consolidations the portal has of it. " +
        `Use it to find what to read with read_articles, read_points and read_annex. The outline is cut when it is long (${MAX_DIVISIONS} divisions, the shallower ones first), and ${MAX_VERSIONS} consolidations and ${MAX_ANNEXES} annexes are listed. ` +
        `With \`as_of\` it is the act as it stood on that day. ${AUTHENTIC}`,
      inputSchema: { act, as_of: asOf, fresh },
      outputSchema: ACT_OUTLINE_OUTPUT,
    },
    handled((a): Promise<OutputOf<typeof ACT_OUTLINE_OUTPUT>> => actOutline(documents, { act: a.act, asOf: a.as_of, fresh: a.fresh })),
  );

  server.registerTool(
    "read_articles",
    {
      title: "Read articles",
      description:
        "The text of articles of an act, as plain text, each with its heading, the divisions it sits in and the notes on its amendments. `articles` is a list of numbers and ranges: \"38-39, 582, 6^1\" (an inserted article is written 6^1, a lettered one 270^2a; a range runs by position in the act). " +
        `With \`neighbours\`, the article before and after each one asked for come too, marked requested: false. A call carries at most ${MAX_ARTICLES} articles and ${MAX_CHARS} characters of article text and notes; when that stops it, the answer says truncated and what to ask for next. ` +
        `Numbers the act does not have are listed in missing. \`notes\` false leaves out the amendment notes. With \`as_of\` it reads the act as it stood on that day. ${AUTHENTIC}`,
      inputSchema: {
        act,
        articles: z.string().trim().min(1).max(500).describe('Article numbers and ranges: "38-39, 582, 6^1". Find the numbers with act_outline or search_in_act.'),
        neighbours: z.boolean().default(false).describe("Also return the article before and after each one asked for."),
        notes: z.boolean().default(true).describe("false: leave out the notes on how each article was amended."),
        as_of: asOf,
        fresh,
      },
      outputSchema: READ_ARTICLES_OUTPUT,
    },
    handled(
      (a): Promise<OutputOf<typeof READ_ARTICLES_OUTPUT>> =>
        readArticles(documents, { act: a.act, articles: a.articles, neighbours: a.neighbours, notes: a.notes, asOf: a.as_of, fresh: a.fresh }),
    ),
  );

  server.registerTool(
    "read_points",
    {
      title: "Read points",
      description:
        "The numbered points of an act that is not written in articles, or not only (the Normele metodologice of the Codul fiscal, a Constitutional Court decision), and the passages of text between them, as plain text with their divisions and amendment notes. " +
        'People cite a point by its number and the division that numbers it ("pct. 13 din titlul II al Normelor"): give `division` ("Titlul II") and `points` ("13-18, 5^1"), or `division` alone for every point in it, or `article` for the points whose opening words apply that article ("25": the norms on art. 25 of the Code). ' +
        'A point number found in several divisions must be narrowed with `division`. A range runs by position in the act; "#12" is the point or passage at position 12, as each answer gives it. ' +
        `A call carries at most ${MAX_POINTS} points and ${MAX_POINT_CHARS} characters of their text and notes; when that stops it, the answer says truncated and what to ask for next. With \`as_of\` it reads the act as it stood on that day. ${AUTHENTIC}`,
      inputSchema: {
        act,
        division,
        points: z.string().trim().max(500).optional().describe('Point numbers, ranges and positions: "13-18, 5^1, #40". Leave it out to read every point of the division.'),
        article: z.string().trim().max(40).optional().describe('Keep only the points whose opening words name this article ("25", "6^1"): "În aplicarea prevederilor art. 25 alin. (1) din Codul fiscal".'),
        notes: z.boolean().default(true).describe("false: leave out the notes on how each point was amended."),
        as_of: asOf,
        fresh,
      },
      outputSchema: READ_POINTS_OUTPUT,
    },
    handled(
      (a): Promise<OutputOf<typeof READ_POINTS_OUTPUT>> =>
        readPoints(documents, { act: a.act, division: a.division, points: a.points, article: a.article, notes: a.notes, asOf: a.as_of, fresh: a.fresh }),
    ),
  );

  server.registerTool(
    "read_annex",
    {
      title: "Read an annex",
      description:
        'One annex of an act as plain text, its tables as Markdown tables, or its preamble, the text before the first article. `annex` is its number in act_outline\'s list ("3"), its label ("Anexa nr. 1", with `division` when several titles have one: "Titlul VIII"), or "preamble". ' +
        `A call carries at most ${MAX_ANNEX_CHARS} characters, ending at a line; a longer annex says truncated and the offset to ask for next. With \`as_of\` it reads the act as it stood on that day. ${AUTHENTIC}`,
      inputSchema: {
        act,
        annex: z.string().trim().min(1).max(100).describe('The annex: its number from act_outline ("3"), its label ("Anexa nr. 1"), or "preamble".'),
        division,
        offset: z.number().int().min(0).max(100_000_000).default(0).describe("Where to start in the annex's text: 0, or the next_offset of the page before."),
        notes: z.boolean().default(true).describe("false: leave out the amendment notes inside the annex."),
        as_of: asOf,
        fresh,
      },
      outputSchema: READ_ANNEX_OUTPUT,
    },
    handled(
      (a): Promise<OutputOf<typeof READ_ANNEX_OUTPUT>> =>
        readAnnex(documents, { act: a.act, annex: a.annex, division: a.division, offset: a.offset, notes: a.notes, asOf: a.as_of, fresh: a.fresh }),
    ),
  );

  server.registerTool(
    "search_in_act",
    {
      title: "Search inside an act",
      description:
        "Finds the places in one act that hold every word of a query, best first, each with an excerpt around the best match: articles, and also the numbered points and passages of an act written in points (the Normele metodologice of the Codul fiscal) and the text of its annexes. Diacritics and case are ignored (ş and ș, ţ and ț alike), and the endings of Romanian are forgiven (\"cota\" finds \"cotele\"). " +
        "Rare words weigh more than common ones, words that stand close together and words in a heading count for more, and a very long article does not win by volume. If nothing holds every word (a query of three or more), it returns the places that hold most of them and says `partial`. " +
        `An annex is searched about 3,000 characters at a time, so every word must stand in one such stretch, and each annex shows once, at its best stretch. Each hit says its kind and what to read it with: an article with read_articles, a point or passage with read_points (\`#position\`), an annex with read_annex (its number and offset). With \`as_of\` it searches the act as it stood on that day. ${AUTHENTIC}`,
      inputSchema: {
        act,
        query: z.string().trim().min(1).max(200).describe("The words to look for, e.g. \"cota de TVA\". Every word must appear in the article, point or annex passage found."),
        limit: z.number().int().min(1).max(MAX_HITS).default(DEFAULT_HITS).describe(`How many hits to return, at most ${MAX_HITS}.`),
        as_of: asOf,
        fresh,
      },
      outputSchema: SEARCH_IN_ACT_OUTPUT,
    },
    handled(
      (a): Promise<OutputOf<typeof SEARCH_IN_ACT_OUTPUT>> => searchInAct(documents, { act: a.act, query: a.query, limit: a.limit, asOf: a.as_of, fresh: a.fresh }),
    ),
  );

  server.registerTool(
    "export_act",
    {
      title: "Export a whole act",
      description:
        "A whole act, a page at a time, for keeping a copy of it (a search index, a mirror, an archive): its preamble, every article, every point and passage outside the articles, and every annex, in that order, each with its place in the act and its amendment notes. " +
        `A page carries whole parts, at most ${MAX_EXPORT_ITEMS} and ${MAX_EXPORT_CHARS} characters of text and notes; a part longer than that comes in pieces at line breaks, each saying its offset and whether it continues. Pass next_cursor back, with the same act, until done is true. ` +
        "Every page reads the same consolidation: if the portal publishes a new one mid-export, the next page says so instead of mixing two forms. For one article or a few, read_articles is the better tool. " +
        `With \`as_of\` it exports the act as it stood on that day. ${AUTHENTIC}`,
      inputSchema: {
        act,
        cursor: z.string().trim().max(500).optional().describe("The next_cursor of the page before; leave it out for the first page."),
        notes: z.boolean().default(true).describe("false: leave out the amendment notes."),
        as_of: asOf,
        fresh,
      },
      outputSchema: EXPORT_ACT_OUTPUT,
    },
    handled(
      (a): Promise<OutputOf<typeof EXPORT_ACT_OUTPUT>> => exportAct(documents, { act: a.act, cursor: a.cursor, notes: a.notes, asOf: a.as_of, fresh: a.fresh }),
    ),
  );
};
