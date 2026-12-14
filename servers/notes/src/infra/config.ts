import { readConfigFile } from "@foreverworks/mcp-kit";
import { z } from "zod";

import { DEFAULT_EVENT_RETENTION_DAYS, DEFAULT_MAX_NOTE_BYTES, type NotesConfig } from "../domain/config.js";
import { configError, fail } from "../domain/errors.js";
import { globProblem } from "../domain/glob.js";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/u;
const VARIABLE = "NOTES_CONFIG";

const glob = z.string().superRefine((value, ctx) => {
  const problem = globProblem(value);
  if (problem !== undefined) ctx.addIssue({ code: "custom", message: `"${value}": ${problem}` });
});

const file = z.strictObject({
  layers: z.record(z.string().regex(NAME, "a layer name is letters, digits, . _ - (at most 63)"), z.strictObject({ links: z.enum(["report", "strict"]).default("report"), indexes: z.array(glob).max(100).default([]) })),
  clients: z.record(z.string().min(1), z.record(z.string(), z.enum(["none", "read", "write"]))).default({}),
  maxNoteBytes: z.number().int().positive().default(DEFAULT_MAX_NOTE_BYTES),
  eventRetentionDays: z.number().positive().default(DEFAULT_EVENT_RETENTION_DAYS),
});

/**
 * The notes config: which layers exist, what each client may do in them, and
 * the size limit of a note. A client that names a layer the file does not
 * define is a mistake worth stopping for, not a right to nothing.
 */
export const loadConfig = async (path: string | undefined): Promise<NotesConfig> => {
  if (path === undefined) return fail(configError("NOTES_CONFIG is not set: the path of the JSON file that names the layers and what each client may do", VARIABLE));
  const parsed = await readConfigFile(path, file, (message) => fail(configError(message, VARIABLE)));
  const known = new Set(Object.keys(parsed.layers));
  for (const [client, rights] of Object.entries(parsed.clients)) {
    for (const layer of Object.keys(rights)) {
      if (!known.has(layer)) return fail(configError(`clients.${client} names the layer "${layer}", which layers does not define`, VARIABLE));
    }
  }
  return { layers: parsed.layers, clients: parsed.clients, maxNoteBytes: parsed.maxNoteBytes, eventRetentionDays: parsed.eventRetentionDays };
};
