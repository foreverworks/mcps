import type { McpServer, OutputOf } from "@foreverworks/mcp-kit";
import { z } from "zod";

import type { Documents } from "../app/documents.js";
import type { Deps } from "../app/ports.js";
import { codes } from "../app/usecases/codes.js";
import { health } from "../app/usecases/health.js";
import { PAGE_SIZE, searchActs } from "../app/usecases/searchActs.js";
import { handled } from "./envelope.js";
import { ACT_OUTLINE_OUTPUT, CODES_OUTPUT, EXPORT_ACT_OUTPUT, HEALTH_OUTPUT, READ_ANNEX_OUTPUT, READ_ARTICLES_OUTPUT, READ_POINTS_OUTPUT, SEARCH_ACTS_OUTPUT, SEARCH_IN_ACT_OUTPUT } from "./outputs.js";
import { type ReaderTexts, registerReaders } from "./readers.js";

const TEXTS: ReaderTexts = {
  act: 'The act: a code\'s key or name from `codes` ("cod-fiscal"), a portal document id ("171282"), or a link to its page on legislatie.just.ro.',
  asOf: "A day, YYYY-MM-DD: read the consolidation that was in force on it instead of the latest one. A day before the oldest consolidation is refused, and the answer names that date.",
  fresh:
    "true: fetch the page from the portal again instead of using the copy this server keeps for a few hours. Use it when an amendment was published today. It fails, and answers the portal's error, when the portal does not answer: it never falls back to the kept copy.",
  answers: "Every answer about an act says which form it read, the date that form was consolidated to and when it was fetched, and that only the text published in Monitorul Oficial is authentic.",
  inPoints: "the Normele metodologice of the Codul fiscal, a Constitutional Court decision",
  midExport: "if the portal publishes a new one mid-export",
};

const OUTPUTS = {
  act_outline: ACT_OUTLINE_OUTPUT,
  read_articles: READ_ARTICLES_OUTPUT,
  read_points: READ_POINTS_OUTPUT,
  read_annex: READ_ANNEX_OUTPUT,
  search_in_act: SEARCH_IN_ACT_OUTPUT,
  export_act: EXPORT_ACT_OUTPUT,
};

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

  registerReaders(server, { documents, texts: TEXTS, outputs: OUTPUTS, seal: (answer) => answer, handled });
};
