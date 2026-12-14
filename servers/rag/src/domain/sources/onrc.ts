import { sameAs, type SourceKind } from "./kind.js";

const ENTITIES = ["srl", "pfa", "ii"] as const;
const OPERATION = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u;

/** What the Romanian trade register asks for one operation of one kind of entity, as observed on a day. */
export const ONRC: SourceKind = {
  name: "onrc",
  reference: "onrc:<entity>/<operation>",
  parse: (identity) => {
    const slash = identity.indexOf("/");
    if (slash <= 0) return { ok: false, error: "an entity, then / and the operation" };
    const entity = identity.slice(0, slash);
    const operation = identity.slice(slash + 1);
    if (!(ENTITIES as readonly string[]).includes(entity)) return { ok: false, error: `the entity is one of ${ENTITIES.join(", ")}` };
    if (!OPERATION.test(operation) || operation.split("/").some((p) => p === "." || p === "..")) return { ok: false, error: `"${operation}" is not an operation name` };
    return { ok: true, parts: { entity, operation } };
  },
  format: (parts) => `onrc:${parts["entity"] ?? ""}/${parts["operation"] ?? ""}`,
  versioning: "latest",
  version: "the day the requirements were observed",
  versionType: "date",
  versionField: "observed",
  fields: {
    entity: { type: "enum", required: true, values: ENTITIES },
    operation: { type: "string", required: true },
    observed: { type: "date", required: true },
    url: { type: "string", required: false },
  },
  recency: "observed",
  agrees: sameAs([
    ["entity", (p) => p["entity"] ?? ""],
    ["operation", (p) => p["operation"] ?? ""],
  ]),
  original: (_parts, meta) => (typeof meta["url"] === "string" ? { url: meta["url"] } : undefined),
  staleAfterDays: 60,
};
