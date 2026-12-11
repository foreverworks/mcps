import type { NotesConfig, Right } from "./config.js";

const ORDER: Readonly<Record<Right, number>> = { none: 0, read: 1, write: 2 };

/** What a client may do in a layer. A layer or a client the config does not name gives nothing. */
export const rightOf = (config: NotesConfig, client: string, layer: string): Right => {
  if (!Object.hasOwn(config.layers, layer)) return "none";
  if (!Object.hasOwn(config.clients, client)) return "none";
  const rights = config.clients[client];
  return rights !== undefined && Object.hasOwn(rights, layer) ? (rights[layer] ?? "none") : "none";
};

/** Write implies read. */
export const allows = (have: Right, need: "read" | "write"): boolean => ORDER[have] >= ORDER[need];

/** The layers a client may read, in the config's order. */
export const readableLayers = (config: NotesConfig, client: string): readonly string[] =>
  Object.keys(config.layers).filter((layer) => allows(rightOf(config, client, layer), "read"));
