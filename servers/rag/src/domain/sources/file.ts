import { posix } from "node:path";

import type { SourceKind } from "./kind.js";

/**
 * A file indexed from a folder by index_path: its absolute path is its reference, and its sha256 its version.
 * A reader opens the path itself, so there is no other original.
 */
export const FILE: SourceKind = {
  name: "file",
  reference: "file:<absolute path>",
  parse: (identity) => {
    if (!identity.startsWith("/")) return { ok: false, error: "the path is absolute" };
    if (identity === "/" || posix.normalize(identity) !== identity || identity.endsWith("/")) return { ok: false, error: "the path is a normalised file path, with no . or .. part, // or trailing /" };
    return { ok: true, parts: { path: identity } };
  },
  format: (parts) => `file:${parts["path"] ?? ""}`,
  versioning: "latest",
  version: "the file's sha256",
  versionType: "sha256",
  fields: { modified: { type: "datetime", required: false } },
  recency: "modified",
  original: () => undefined,
  staleAfterDays: 30,
};
