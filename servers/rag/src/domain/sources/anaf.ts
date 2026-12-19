import { sameAs, type SourceKind } from "./kind.js";

const COLLECTIONS = ["formulare", "saft", "efactura", "etransport", "servicii-web"] as const;
const SEGMENT = /^[a-z0-9_-]+$/u;

/** The technical files the Romanian tax authority publishes for filers and software (form structures, schemas, code lists, rules, guides, web service APIs), as observed on a day. */
export const ANAF: SourceKind = {
  name: "anaf",
  reference: "anaf:<collection>/<document>",
  parse: (identity) => {
    const slash = identity.indexOf("/");
    if (slash <= 0) return { ok: false, error: "a collection, then / and the document" };
    const collection = identity.slice(0, slash);
    const document = identity.slice(slash + 1);
    if (!(COLLECTIONS as readonly string[]).includes(collection)) return { ok: false, error: `the collection is one of ${COLLECTIONS.join(", ")}` };
    const segments = document.split("/");
    if (segments.length > 2 || !segments.every((s) => SEGMENT.test(s))) return { ok: false, error: `"${document}" is one or two names of lowercase letters, digits, _ and -, joined by /` };
    return { ok: true, parts: { collection, document } };
  },
  format: (parts) => `anaf:${parts["collection"] ?? ""}/${parts["document"] ?? ""}`,
  versioning: "latest",
  version: "the day the file was observed",
  versionType: "date",
  versionField: "observed",
  fields: {
    collection: { type: "enum", required: true, values: COLLECTIONS },
    document: { type: "string", required: true },
    observed: { type: "date", required: true },
    kind: { type: "string", required: false },
    url: { type: "string", required: false },
  },
  recency: "observed",
  agrees: sameAs([
    ["collection", (p) => p["collection"] ?? ""],
    ["document", (p) => p["document"] ?? ""],
  ]),
  original: (_parts, meta) => (typeof meta["url"] === "string" ? { url: meta["url"] } : undefined),
  staleAfterDays: 60,
};
