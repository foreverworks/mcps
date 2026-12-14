import { relativePathProblem, sameAs, type SourceKind } from "./kind.js";

/** A layer name, as a notes server gives it: no ':', '/' or space. */
export const LAYER = /^[^:/\s]+$/u;

/**
 * A note of a notes server, kept in step by the follower (app/follow): its layer and path are its reference,
 * the server's version number its version, and the server's `get` reads it.
 */
export const NOTES: SourceKind = {
  name: "notes",
  reference: "notes:<layer>/<path>",
  parse: (identity) => {
    const slash = identity.indexOf("/");
    if (slash <= 0) return { ok: false, error: "a layer, then / and the note's path" };
    const layer = identity.slice(0, slash);
    const path = identity.slice(slash + 1);
    if (!LAYER.test(layer)) return { ok: false, error: "a layer name has no ':', '/' or space" };
    const problem = relativePathProblem(path);
    return problem === undefined ? { ok: true, parts: { layer, path } } : { ok: false, error: problem };
  },
  format: (parts) => `notes:${parts["layer"] ?? ""}/${parts["path"] ?? ""}`,
  versioning: "latest",
  version: "the note's version number",
  versionType: "int",
  fields: {
    layer: { type: "string", required: true },
    path: { type: "string", required: true },
    modified: { type: "datetime", required: true },
    type: { type: "string", required: false },
    name: { type: "string", required: false },
  },
  recency: "modified",
  agrees: sameAs([
    ["layer", (p) => p["layer"] ?? ""],
    ["path", (p) => p["path"] ?? ""],
  ]),
  original: (parts) => ({ server: "notes", tool: "get", args: { layer: parts["layer"], path: parts["path"] } }),
  staleAfterDays: 2,
  // A versioning of `latest` stores a note under its reference, so its key starts with its layer's prefix.
  partition: { name: "layer", of: (parts) => parts["layer"] ?? "", keyPrefix: (layer) => `notes:${layer}/` },
};
