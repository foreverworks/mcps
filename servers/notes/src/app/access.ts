import type { NotesConfig } from "../domain/config.js";
import { forbidden, fail } from "../domain/errors.js";
import { allows, readableLayers, rightOf } from "../domain/rights.js";
import type { Deps } from "./ports.js";

export type Caller = { readonly config: NotesConfig; readonly client: string };

/** The config and the caller. */
export const caller = async (deps: Deps): Promise<Caller> => ({ config: await deps.config(), client: deps.client() });

/** Refuses (`forbidden`) unless the client may read or write the layer; names no more than the client already knows. */
export const requireRight = (who: Caller, layer: string, need: "read" | "write"): void => {
  if (!allows(rightOf(who.config, who.client, layer), need))
    return fail(forbidden(`client "${who.client}" may not ${need} layer "${layer}" (no such layer, or no ${need} right to it)`));
};

/** The layers to read: the one asked for, which the client must be allowed to read, else every layer it may read. */
export const layersToRead = (who: Caller, layer: string | undefined): readonly string[] => {
  if (layer === undefined) return readableLayers(who.config, who.client);
  requireRight(who, layer, "read");
  return [layer];
};
