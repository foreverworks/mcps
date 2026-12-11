import { isIsoDate, type McpServer, type OutputOf } from "@foreverworks/mcp-kit";
import { z } from "zod";

import type { Documents } from "../app/documents.js";
import type { Deps } from "../app/ports.js";
import { codes } from "../app/usecases/codes.js";
import { health } from "../app/usecases/health.js";
import { actOutline, MAX_ANNEXES, MAX_DIVISIONS, MAX_VERSIONS } from "../app/usecases/outline.js";
import { MAX_ARTICLES, MAX_CHARS, readArticles } from "../app/usecases/readArticles.js";
import { PAGE_SIZE, searchActs } from "../app/usecases/searchActs.js";
import { DEFAULT_HITS, MAX_HITS, searchInAct } from "../app/usecases/searchInAct.js";
import { handled } from "./envelope.js";
import { ACT_OUTLINE_OUTPUT, CODES_OUTPUT, HEALTH_OUTPUT, READ_ARTICLES_OUTPUT, SEARCH_ACTS_OUTPUT, SEARCH_IN_ACT_OUTPUT } from "./outputs.js";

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

const AUTHENTIC = "Every answer about an act says which form it read, the date that form was consolidated to and when it was fetched, and that only the text published in Monitorul Oficial is authentic.";

/** The whole tool surface. */
export const registerAll = (server: McpServer, deps: Deps, documents: Documents): void => {
  server.registerTool(
    "health",
    {
      title: "Health",
      description:
        "Checks that the Portal Legislativ's search service answers, and how long it took. If it does not, the answer carries what the portal said. The portal turns away some networks, mostly outside the EU: a server running on one of them cannot read the portal until it runs somewhere else.",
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
        "The shape of an act, before reading it: its divisions (books, titles, chapters, sections) each with the first and last article it holds, how many articles it has, the first and last, the length of the text before the first article, its annexes, and the consolidations the portal has of it. " +
        `Use it to find the article numbers to read. The outline is cut when it is long (${MAX_DIVISIONS} divisions, the shallower ones first), and ${MAX_VERSIONS} consolidations and ${MAX_ANNEXES} annexes are listed. ` +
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
        "The text of articles of an act, as plain text, each with its heading, the divisions it sits in and the notes on its amendments. `articles` is a list of numbers and ranges: \"38-39, 582, 6^1\" (an inserted article is written 6^1; a range runs by position in the act). " +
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
    "search_in_act",
    {
      title: "Search inside an act",
      description:
        "Finds the articles of one act that hold every word of a query, best first, each with an excerpt around the best match and its place in the act. Diacritics and case are ignored (ş and ș, ţ and ț alike), and the endings of Romanian are forgiven (\"cota\" finds \"cotele\"). " +
        "Rare words weigh more than common ones, words that stand close together and words in an article's heading count for more, and a very long article does not win by volume. If no article holds every word (a query of three or more), it returns the ones that hold most of them and says `partial`. " +
        `Read the articles it finds with read_articles. With \`as_of\` it searches the act as it stood on that day. ${AUTHENTIC}`,
      inputSchema: {
        act,
        query: z.string().trim().min(1).max(200).describe("The words to look for, e.g. \"cota de TVA\". Every word must appear in an article."),
        limit: z.number().int().min(1).max(MAX_HITS).default(DEFAULT_HITS).describe(`How many articles to return, at most ${MAX_HITS}.`),
        as_of: asOf,
        fresh,
      },
      outputSchema: SEARCH_IN_ACT_OUTPUT,
    },
    handled(
      (a): Promise<OutputOf<typeof SEARCH_IN_ACT_OUTPUT>> => searchInAct(documents, { act: a.act, query: a.query, limit: a.limit, asOf: a.as_of, fresh: a.fresh }),
    ),
  );
};
