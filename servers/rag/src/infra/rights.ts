import { readConfigFile } from "@foreverworks/mcp-kit";
import { z } from "zod";

import { COLLECTION_NAME } from "../domain/names.js";
import { configError, fail } from "../domain/errors.js";
import type { Rights } from "../domain/rights.js";
import { LAYER } from "../domain/sources/notes.js";

const VARIABLE = "RAG_RIGHTS_FILE";

/** A list of names, or `["*"]` alone for every name, including ones made later. */
const names = (what: string, pattern: RegExp) =>
  z
    .array(z.string())
    .max(1000)
    .superRefine((list, ctx) => {
      if (list.includes("*") && list.length > 1) ctx.addIssue({ code: "custom", message: `"*" means every ${what} and stands alone in its list` });
      for (const name of list) if (name !== "*" && !pattern.test(name)) ctx.addIssue({ code: "custom", message: `"${name.slice(0, 80)}" is not a ${what} name` });
    })
    .default([]);

const file = z.strictObject({
  clients: z.record(
    z.string().min(1).max(200),
    z.strictObject({
      read: names("collection", COLLECTION_NAME),
      write: names("collection", COLLECTION_NAME),
      layers: names("layer", LAYER),
      admin: z.boolean().default(false),
    }),
  ),
});

/**
 * RAG_RIGHTS_FILE: what each client (the kit's name for a token, `token-<client>`) may read and write. Undefined
 * when the variable is unset: every caller then has every right, as before rights existed. A file that cannot be
 * read, is not JSON, has a key this server does not know or a name that is not one stops the server at start,
 * naming what is wrong. Read once: a change of rights is a restart.
 */
export const loadRights = async (env: NodeJS.ProcessEnv): Promise<Rights | undefined> => {
  const path = env[VARIABLE]?.trim();
  if (!path) return undefined;
  const parsed = await readConfigFile(path, file, (message) => fail(configError(message.replace(/^app config/u, "the rights file"), VARIABLE)));
  return { clients: parsed.clients };
};
