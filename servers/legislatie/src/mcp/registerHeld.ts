import { makeHandled, type McpServer, type OutputOf } from "@foreverworks/mcp-kit";
import { z } from "zod";

import type { Documents } from "../app/documents.js";
import { type HeldCopyPort, heldCodes, heldHealth, searchHeld } from "../app/usecases/heldActs.js";
import { type AppError, asAppError, remedyFor } from "../domain/errors.js";
import {
  HELD_ACT_OUTLINE_OUTPUT,
  HELD_CODES_OUTPUT,
  HELD_EXPORT_ACT_OUTPUT,
  HELD_HEALTH_OUTPUT,
  HELD_READ_ANNEX_OUTPUT,
  HELD_READ_ARTICLES_OUTPUT,
  HELD_READ_POINTS_OUTPUT,
  HELD_SEARCH_ACTS_OUTPUT,
  HELD_SEARCH_IN_ACT_OUTPUT,
} from "./outputs.js";
import { type ReaderTexts, registerReaders } from "./readers.js";

/** What the hosted server tells a client: the same tools as the one that reads the live portal, over the acts it holds. */
export const HELD_INSTRUCTIONS =
  "Romanian legislation from a nightly copy of the Ministry of Justice's Portal Legislativ: the codes and the main fiscal, accounting, e-invoicing and company acts, consolidated, article by article," +
  " as in force today or on an earlier day (as_of). It holds only the acts `codes` lists; `search_acts` finds one by title or number. Then `act_outline` shows its divisions and article numbers," +
  " `read_articles` gives the text and `search_in_act` finds the articles on a subject. Read the note in each answer: it says what the copy may lack. This is a working text, not the authentic one," +
  " which is only what Monitorul Oficial published: say so when quoting it as law.";

const TEXTS: ReaderTexts = {
  act: 'The act: its key or name from `codes` ("cod-fiscal", "Codul fiscal"), its number as people cite it ("OUG 44/2008", "Legea 31/1990"), a portal document id ("171282"), or a link to its page on legislatie.just.ro. An act that is not held is refused, and the answer says where to read it.',
  asOf: "A day, YYYY-MM-DD: read the consolidation that was in force on it instead of the latest one. A day before the oldest consolidation is refused, and the answer names that date. When the consolidation of that day is not held, the answer is the last one held before it, and its note names what is missing. A text the copy holds without a record of its form (form unrecorded) is never given for a day.",
  fresh: undefined,
  answers:
    "It answers from a nightly copy of the portal that holds the acts `codes` lists: the codes and the main fiscal, accounting, e-invoicing and company acts. Every answer says which form it read, the date that form was consolidated to (or the day the copy files it under, when its form is not recorded), when the copy was last compared with the portal, what the copy may lack, and that only the text published in Monitorul Oficial is authentic.",
  inPoints: "the Normele metodologice of the Codul fiscal, the accounting regulations of OMFP 1802/2014",
  midExport: "if a newer copy changes the act mid-export",
};

const OUTPUTS = {
  act_outline: HELD_ACT_OUTLINE_OUTPUT,
  read_articles: HELD_READ_ARTICLES_OUTPUT,
  read_points: HELD_READ_POINTS_OUTPUT,
  read_annex: HELD_READ_ANNEX_OUTPUT,
  search_in_act: HELD_SEARCH_IN_ACT_OUTPUT,
  export_act: HELD_EXPORT_ACT_OUTPUT,
};

const heldRemedy = (error: AppError): string => {
  switch (error.kind) {
    case "not_found":
      return "check the act (codes lists the ones held, search_acts finds one) and the article numbers (act_outline lists them); an act that is not held is read on the portal";
    case "api":
      return "retry in a minute";
    case "drift":
      return "this server's copy of the act is not whole, so it does not answer from it: read the act on the portal, and report it at https://github.com/foreverworks/mcps/issues";
    default:
      return remedyFor(error);
  }
};

const handled = makeHandled({ asAppError, remedyFor: heldRemedy });

/** An answer with the time the copy was last compared with the portal in place of the time a page was fetched; without it when that was not recorded (epoch 0). */
const checked = ({ fetched_at: at, ...answer }: { readonly fetched_at: string }): object => (Date.parse(at) === 0 ? answer : { ...answer, checked_at: at });

/** The hosted server's tools: the names of the live one's (register.ts), over a copy of the portal. */
export const registerHeld = (server: McpServer, port: HeldCopyPort, documents: Documents): void => {
  server.registerTool(
    "health",
    {
      title: "Health",
      description: "Says which copy of the legislation is being served: how many acts and consolidations it holds, when it was last compared with the Portal Legislativ, when it was built, and what is wrong with it, if anything is.",
      inputSchema: {},
      outputSchema: HELD_HEALTH_OUTPUT,
    },
    handled((): Promise<OutputOf<typeof HELD_HEALTH_OUTPUT>> => heldHealth(port)),
  );

  server.registerTool(
    "codes",
    {
      title: "Acts held",
      description:
        "Every act this server holds: the codes and the main fiscal, accounting, e-invoicing and company acts. For each: the key to pass as `act`, its name and number, its page on the portal, the day its text was consolidated to, and how far back its earlier consolidations go. An act that is not in this list is not on this server.",
      inputSchema: {},
      outputSchema: HELD_CODES_OUTPUT,
    },
    handled((): Promise<OutputOf<typeof HELD_CODES_OUTPUT>> => heldCodes(port)),
  );

  server.registerTool(
    "search_acts",
    {
      title: "Search the acts held",
      description:
        "Finds an act among the ones this server holds, by words of its title, its number, its year or its type; give at least one. It searches titles, not texts (search_in_act searches the text of one act), and only the acts held, not the whole Portal Legislativ: finding nothing means the act is not on this server, not that it does not exist.",
      inputSchema: {
        title: z.string().trim().max(200).optional().describe('Words of the act\'s title or name: "codul fiscal", "e-factura", "partida simpla".'),
        number: z.string().trim().max(20).optional().describe('The act\'s number, alone or with its year: "227", "227/2015".'),
        year: z.number().int().min(1800).max(2100).optional().describe("The year the act is dated."),
        type: z.string().trim().max(60).optional().describe('Keep only acts of this type: "lege", "ordonanta de urgenta", "ordin", "cod"; case and diacritics are ignored.'),
      },
      outputSchema: HELD_SEARCH_ACTS_OUTPUT,
    },
    handled((a): Promise<OutputOf<typeof HELD_SEARCH_ACTS_OUTPUT>> => searchHeld(port, { title: a.title, number: a.number, year: a.year, type: a.type })),
  );

  registerReaders(server, { documents, texts: TEXTS, outputs: OUTPUTS, seal: checked, handled });
};
