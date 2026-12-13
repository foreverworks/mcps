import { z } from "zod";

import { fail } from "./errors.js";

/**
 * The documents ONRC asks for each operation, as the `onrc` config of the
 * published dataset holds them: one row per version of one operation for one
 * entity type, the current one having no `replaced_at`. Pure: nothing here
 * reads a file or the network.
 *
 * The columns are the dataset's contract. A column or a field the server
 * depends on that goes missing fails as `drift` rather than travelling on as
 * an empty value; a field the dataset adds is ignored.
 */

/** What a document line asks: `always` it is needed, `dupa-caz` it depends on the case named in `case`, `daca-este-cazul` only if it applies. A value the dataset adds later passes through as it is. */
export type Condition = "always" | "dupa-caz" | "daca-este-cazul" | (string & {});

export type Form = { readonly code?: string; readonly label: string; readonly url: string; readonly file?: string };

export type RequiredDocument = {
  readonly text: string;
  readonly condition: Condition;
  readonly case?: string;
  readonly forms: readonly Form[];
  readonly details: readonly string[];
  readonly models: readonly string[];
};

export type Procedure = {
  readonly entity: string;
  readonly operation: string;
  readonly title: string;
  readonly sourceUrl: string;
  /** The page the text was read from, when it is not `sourceUrl`. */
  readonly readFrom?: string;
  /** YYYY-MM-DD, the day the page was read. */
  readonly observedAt: string;
  /** YYYY-MM-DD when a newer version replaced this one; none while it is current. */
  readonly replacedAt?: string;
  readonly documents: readonly RequiredDocument[];
  readonly fees: readonly string[];
  readonly legalBasis: readonly string[];
  readonly notes: readonly string[];
};

const optionalText = z.string().nullish().transform((v) => (v === null || v === undefined || v === "" ? undefined : v));

const formWire = z.looseObject({ code: optionalText, label: z.string(), url: z.string(), file: optionalText });

const documentWire = z.looseObject({
  text: z.string(),
  condition: z.string(),
  case: optionalText,
  forms: z.array(formWire).nullish(),
  details: z.array(z.string()).nullish(),
  models: z.array(z.string()).nullish(),
});

const documentsWire = z.array(documentWire);

const stringList = z.array(z.string()).nullish().transform((v) => v ?? []);

/** A date column comes back as a Date (a parquet DATE) or as text (a string column): both end as YYYY-MM-DD. */
const dateText = z.union([z.date().transform((d) => d.toISOString().slice(0, 10)), z.string().regex(/^\d{4}-\d{2}-\d{2}/, "a date, YYYY-MM-DD").transform((s) => s.slice(0, 10))]);

const rowWire = z.looseObject({
  entity: z.string(),
  operation: z.string(),
  title: z.string(),
  source_url: z.string(),
  read_from: optionalText,
  observed_at: dateText,
  replaced_at: dateText.nullish(),
  documents: z.string(),
  fees: stringList,
  legal_basis: stringList,
  notes: stringList,
});

const documentOf = (d: z.infer<typeof documentWire>): RequiredDocument => ({
  text: d.text,
  condition: d.condition,
  ...(d.case === undefined ? {} : { case: d.case }),
  forms: (d.forms ?? []).map((f): Form => ({ ...(f.code === undefined ? {} : { code: f.code }), label: f.label, url: f.url, ...(f.file === undefined ? {} : { file: f.file }) })),
  details: d.details ?? [],
  models: d.models ?? [],
});

/** One row of the Parquet file, as the reader returned it, to a procedure. `drift` when the row is not what the dataset's contract says. */
export const procedureFromRow = (row: unknown): Procedure => {
  const parsed = rowWire.safeParse(row);
  if (!parsed.success) return fail({ kind: "drift", message: `a row of the procedures dataset is not in the documented shape: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "row"}: ${i.message}`).join("; ")}` });
  const r = parsed.data;
  let documents: z.infer<typeof documentsWire>;
  try {
    const decoded = documentsWire.safeParse(JSON.parse(r.documents));
    if (!decoded.success) return fail({ kind: "drift", message: `the documents of ${r.entity}/${r.operation} are not in the documented shape: ${decoded.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` });
    documents = decoded.data;
  } catch {
    return fail({ kind: "drift", message: `the documents of ${r.entity}/${r.operation} are not JSON` });
  }
  return {
    entity: r.entity.trim().toLowerCase(),
    operation: r.operation,
    title: r.title,
    sourceUrl: r.source_url,
    ...(r.read_from === undefined || r.read_from === r.source_url ? {} : { readFrom: r.read_from }),
    observedAt: r.observed_at,
    ...(r.replaced_at === null || r.replaced_at === undefined ? {} : { replacedAt: r.replaced_at }),
    documents: documents.map(documentOf),
    fees: r.fees,
    legalBasis: r.legal_basis,
    notes: r.notes,
  };
};

/** The key two spellings of one name share: no diacritics, lower case, words joined with hyphens ("Sedii secundare" and "sedii-secundare"). */
export const slug = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** The entity types in the order a reader expects them; any other follows alphabetically. */
const ENTITY_ORDER = ["srl", "pfa", "ii", "if"];
const entityRank = (entity: string): number => {
  const at = ENTITY_ORDER.indexOf(entity);
  return at === -1 ? ENTITY_ORDER.length : at;
};
const byEntity = (a: string, b: string): number => entityRank(a) - entityRank(b) || a.localeCompare(b);

/** The versions in force: those no newer version replaced. Should two be, the one read last wins. */
export const currentOf = (all: readonly Procedure[]): readonly Procedure[] => {
  const kept = new Map<string, Procedure>();
  for (const p of all) {
    if (p.replacedAt !== undefined) continue;
    const key = `${p.entity}/${slug(p.operation)}`;
    const held = kept.get(key);
    if (held === undefined || p.observedAt >= held.observedAt) kept.set(key, p);
  }
  return [...kept.values()];
};

export type OperationEntry = { readonly operation: string; readonly title: string; readonly observed_at: string };
export type EntityOperations = { readonly entity: string; readonly operations: readonly OperationEntry[] };

/** What the dataset knows now, by entity type. Only current versions. */
export const operationsOf = (all: readonly Procedure[]): readonly EntityOperations[] => {
  const byType = new Map<string, OperationEntry[]>();
  for (const p of currentOf(all)) {
    const list = byType.get(p.entity) ?? [];
    list.push({ operation: p.operation, title: p.title, observed_at: p.observedAt });
    byType.set(p.entity, list);
  }
  return [...byType.keys()].sort(byEntity).map((entity) => ({ entity, operations: (byType.get(entity) ?? []).sort((a, b) => a.operation.localeCompare(b.operation)) }));
};

export type Lookup =
  | { readonly kind: "found"; readonly procedure: Procedure }
  | { readonly kind: "unknown_entity"; readonly known: readonly EntityOperations[] }
  | { readonly kind: "unknown_operation"; readonly entity: string; readonly known: readonly OperationEntry[] };

/** One operation of one entity type: by its name or by its title, whatever the case, spacing or diacritics. */
export const lookup = (all: readonly Procedure[], entity: string, operation: string): Lookup => {
  const entityKey = slug(entity);
  const known = operationsOf(all);
  const group = known.find((g) => slug(g.entity) === entityKey);
  if (group === undefined) return { kind: "unknown_entity", known };
  const wanted = slug(operation);
  const found = currentOf(all).find((p) => p.entity === group.entity && (slug(p.operation) === wanted || slug(p.title) === wanted));
  return found === undefined ? { kind: "unknown_operation", entity: group.entity, known: group.operations } : { kind: "found", procedure: found };
};
