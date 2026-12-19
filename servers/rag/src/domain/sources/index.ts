import { ANAF } from "./anaf.js";
import { FILE } from "./file.js";
import { GITHUB_ISSUE } from "./githubIssue.js";
import type { SourceKind } from "./kind.js";
import { LEGISLATIE } from "./legislatie.js";
import { NOTES } from "./notes.js";
import { ONRC } from "./onrc.js";
import { URL_KIND } from "./url.js";

/** Every source kind this server knows: the closed list a collection's `source_kind` is one of. */
export const SOURCE_KINDS: readonly SourceKind[] = [FILE, NOTES, GITHUB_ISSUE, LEGISLATIE, ONRC, ANAF, URL_KIND];

export const SOURCE_KIND_NAMES = SOURCE_KINDS.map((k) => k.name) as [string, ...string[]];

export const sourceKindNamed = (name: string | null | undefined): SourceKind | undefined => SOURCE_KINDS.find((k) => k.name === name);

/** A kind as list_collections and the tool descriptions show it. */
export const describeKind = (kind: SourceKind) => ({
  reference: kind.reference,
  versioning: kind.versioning,
  version: kind.version,
  fields: Object.fromEntries(Object.entries(kind.fields).map(([name, f]) => [name, { type: f.type, required: f.required, ...(f.values === undefined ? {} : { values: f.values }) }])),
  ...(kind.recency === undefined ? {} : { recency: kind.recency }),
  stale_after_days: kind.staleAfterDays,
});
