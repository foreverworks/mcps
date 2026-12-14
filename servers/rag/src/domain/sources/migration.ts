import { parseRef, type SourceKind } from "./kind.js";

/**
 * Moving a collection made before source kinds to one: each stored source (a path, a URL, a bare name) is
 * given the reference of its kind, by a prefix rewrite or by a named rule for a shape a prefix cannot map.
 * Pure: the store applies the result (infra/store.ts, migrateCollection).
 *
 *   prefix: {"from": "/srv/notes/", "to": "notes:main/"} rewrites a source that starts with `from`
 *   github-issue-path: `<any folder>/<owner>/<repo>/<number>.md` to `github-issue:<owner>/<repo>#<number>`
 *   legislatie-url: `https://legislatie.just.ro/Public/DetaliiDocument/<id>#<unit>` to `legislatie:<id>/<unit>`
 */

export type MigrationRule = { readonly rule: "prefix"; readonly from: string; readonly to: string } | { readonly rule: "github-issue-path" } | { readonly rule: "legislatie-url" };

/** The rules a plan names, with the kind each maps to (prefix maps to any). */
export const NAMED_RULES = { "github-issue-path": "github-issue", "legislatie-url": "legislatie" } as const;

/** A legacy document's new name: its reference, the key it is stored under, and the path it was read from when its source was one. */
export type Rekeyed = { readonly ref: string; readonly key: string; readonly origin?: string | undefined };

const ISSUE_PATH = /\/([^/]+)\/([^/]+)\/([1-9]\d*)\.md$/u;
const LEGISLATIE_URL = /^https?:\/\/legislatie\.just\.ro\/Public\/DetaliiDocument(?:Afis)?\/(\d+)#(.+)$/u;

/** The reference a rule gives a source, before the kind checks it; undefined when the source is not of the rule's shape. */
const refOf = (rule: MigrationRule, source: string): string | undefined => {
  switch (rule.rule) {
    case "prefix":
      return source.startsWith(rule.from) ? `${rule.to}${source.slice(rule.from.length)}` : undefined;
    case "github-issue-path": {
      const found = ISSUE_PATH.exec(source);
      return found === null ? undefined : `github-issue:${found[1] ?? ""}/${found[2] ?? ""}#${found[3] ?? ""}`;
    }
    case "legislatie-url": {
      const found = LEGISLATIE_URL.exec(source);
      return found === null ? undefined : `legislatie:${found[1] ?? ""}/${decodeURIComponent(found[2] ?? "")}`;
    }
  }
};

/**
 * A legacy source's new name under a kind, or why the rule cannot give it one. A document of an `intervals`
 * kind is keyed by its bare reference until its feeder names its version: the first write of a version of that
 * reference takes it over, keeping its embeddings (app/usecases/indexing.ts and importing.ts).
 */
export const rekey = (kind: SourceKind, rule: MigrationRule, source: string): { readonly ok: true; readonly value: Rekeyed } | { readonly ok: false; readonly error: string } => {
  let ref: string | undefined;
  try {
    ref = refOf(rule, source);
  } catch {
    ref = undefined;
  }
  if (ref === undefined) return { ok: false, error: rule.rule === "prefix" ? `it does not start with ${JSON.stringify(rule.from)}` : `it is not of the shape ${rule.rule} maps` };
  const parsed = parseRef(kind, ref);
  if (!parsed.ok) return { ok: false, error: `it maps to ${parsed.error}` };
  return { ok: true, value: { ref, key: ref, ...(source.startsWith("/") ? { origin: source } : {}) } };
};
