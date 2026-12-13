import { z } from "zod";

import { listOperations, requirements } from "../../app/usecases/procedures.js";
import type { Registrar } from "./types.js";

const CONDITIONS =
  'Each document line has a `condition`: "always" (needed every time), "dupa-caz" (needed in the case its `case` names) or "daca-este-cazul" (needed only if it applies to this filing; the registrar judges that, so say it applies and let the filer confirm).';

export const registerProcedures: Registrar = (server, deps, handled) => {
  server.registerTool(
    "operations",
    {
      title: "Operations ONRC publishes documents for",
      description:
        "What the register's published requirements cover, by entity type (srl, pfa, ii): each operation's name, its title as the office words it, and the day its page was read. " +
        "Call it first to find the operation name `requirements` takes (opening a branch or workplace, changing the registered office, changing activities, appointing an administrator). " +
        "Only the versions in force are listed. Needs no sign-in: it works without a portal session. The answer names the dataset revision it came from.",
      inputSchema: {},
    },
    handled(() => listOperations(deps)),
  );

  server.registerTool(
    "requirements",
    {
      title: "Documents ONRC asks for an operation",
      description:
        "The documents ONRC's own pages list for one operation of one entity type, each line with its condition, the forms to fill (with their codes and URLs, such as 11-10-160), " +
        "the detail pages and models it points to, the fees, the legal basis and notes, the source page and the day it was read, and the dataset revision the answer came from. " +
        `${CONDITIONS} ` +
        "A list the page does not give is left out, so a missing `fees` is not a statement that there is none. " +
        "An operation it does not know answers with the ones it does know for that entity type. " +
        "It reads published pages, not your case: the registrar decides what a filing needs, so treat the answer as a checklist to confirm, not as legal advice. " +
        "Needs no sign-in.",
      inputSchema: {
        entity: z.string().trim().min(1).max(100).describe("The entity type: srl, pfa or ii (see operations for what the dataset holds)."),
        operation: z.string().trim().min(1).max(100).describe("The operation's name or title from operations, such as sedii-secundare; case, spacing and diacritics do not matter."),
      },
    },
    handled((args) => requirements(deps, { entity: args.entity, operation: args.operation })),
  );
};
