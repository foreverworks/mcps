import { asDate, fieldValue, type Checked } from "./document.js";
import type { Field, FieldType, Meta, MetaValue, SourceKind } from "./kind.js";

/**
 * A metadata filter, as search and list_sources take it:
 *
 *   { "<field>": <value> | {"in": [...]} | {"gte": x, "gt": x, "lte": x, "lt": x} | {"contains": x} }
 *
 * checked against the kinds of every collection it is applied to, so a field one of them does not declare is
 * an error that names it. Values are normalised as stored values are (document.ts), so a datetime compares by text; a plain day given for a datetime field reads as that day's start in UTC.
 */

export type Condition =
  | { readonly field: string; readonly type: FieldType; readonly op: "eq"; readonly value: string | number }
  | { readonly field: string; readonly type: FieldType; readonly op: "in"; readonly values: readonly (string | number)[] }
  | { readonly field: string; readonly type: FieldType; readonly op: "range"; readonly gte?: string | number; readonly gt?: string | number; readonly lte?: string | number; readonly lt?: string | number }
  | { readonly field: string; readonly type: FieldType; readonly op: "contains"; readonly value: string };

/** Documents read on one day: an `intervals` kind's version in force then; a `latest` kind's documents are all read. */
export type DocumentFilter = { readonly conditions: readonly Condition[]; readonly asOf?: string | undefined };

const RANGE = ["gte", "gt", "lte", "lt"] as const;
const ORDERED: ReadonlySet<FieldType> = new Set(["int", "date", "datetime"]);
const MAX_IN = 100;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A scalar for a field: a list's items are texts, and every other value is its own field's; a plain day for a datetime field is that day's start in UTC. */
const scalar = (field: Field, value: unknown): string | number | undefined => {
  if (field.type === "datetime" && asDate(value) !== undefined) return `${value as string}T00:00:00.000Z`;
  const checked: MetaValue | undefined = field.type === "string[]" ? fieldValue({ type: "string", required: false }, value) : fieldValue(field, value);
  return typeof checked === "string" || typeof checked === "number" ? checked : undefined;
};

/** One field's condition, read against the field as one kind declares it. */
const conditionOf = (name: string, field: Field, given: unknown): Checked<Condition> => {
  const wrong = (why: string): Checked<Condition> => ({ ok: false, error: `where.${name}: ${why}` });
  if (!isObject(given)) {
    if (field.type === "string[]") return wrong('a list field is filtered with {"contains": value}');
    const value = scalar(field, given);
    return value === undefined ? wrong(`not a value of a ${field.type} field${field.values === undefined ? "" : ` (${field.values.join(", ")})`}`) : { ok: true, value: { field: name, type: field.type, op: "eq", value } };
  }
  const keys = Object.keys(given);
  if (keys.length === 1 && keys[0] === "in") {
    const list = given["in"];
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_IN) return wrong(`"in" takes a list of 1 to ${MAX_IN} values`);
    if (field.type === "string[]") return wrong('a list field is filtered with {"contains": value}');
    const values = list.map((v) => scalar(field, v));
    if (values.some((v) => v === undefined)) return wrong(`every value of "in" is a value of a ${field.type} field`);
    return { ok: true, value: { field: name, type: field.type, op: "in", values: values as (string | number)[] } };
  }
  if (keys.length === 1 && keys[0] === "contains") {
    if (field.type !== "string[]") return wrong('"contains" is for list fields');
    const value = scalar(field, given["contains"]);
    return typeof value === "string" ? { ok: true, value: { field: name, type: field.type, op: "contains", value } } : wrong('"contains" takes a non-empty text');
  }
  if (keys.length > 0 && keys.every((k) => (RANGE as readonly string[]).includes(k))) {
    if (!ORDERED.has(field.type)) return wrong(`a range is for int, date and datetime fields, and this one is ${field.type}`);
    const bounds: Record<string, string | number> = {};
    for (const k of keys) {
      const value = scalar(field, given[k]);
      if (value === undefined) return wrong(`"${k}" is not a value of a ${field.type} field`);
      bounds[k] = value;
    }
    return { ok: true, value: { field: name, type: field.type, op: "range", ...bounds } };
  }
  return wrong('a value, or an object of "in", "contains", or the bounds "gte", "gt", "lte", "lt"');
};

/**
 * The conditions of a filter, checked against every collection it reads: each field must be declared by each
 * collection's kind with the same type, so one condition means the same thing everywhere.
 */
export const parseWhere = (where: unknown, scope: readonly { readonly collection: string; readonly kind: SourceKind | undefined }[]): Checked<readonly Condition[]> => {
  if (where === undefined) return { ok: true, value: [] };
  if (!isObject(where)) return { ok: false, error: "where is an object of fields and their conditions" };
  const conditions: Condition[] = [];
  for (const [name, given] of Object.entries(where)) {
    let first: { readonly field: Field; readonly kind: string } | undefined;
    for (const { collection, kind } of scope) {
      if (kind === undefined) return { ok: false, error: `collection "${collection}" has no source kind yet, so it declares no field to filter by; leave it out of the search, or migrate it` };
      const field = kind.fields[name];
      if (field === undefined) return { ok: false, error: `collection "${collection}" holds ${kind.name} documents, which do not declare "${name}" (they declare ${Object.keys(kind.fields).join(", ")})` };
      if (first !== undefined && first.field.type !== field.type) return { ok: false, error: `"${name}" is a ${first.field.type} field of ${first.kind} documents and a ${field.type} field of ${kind.name} ones: filter one kind at a time` };
      first ??= { field, kind: kind.name };
    }
    if (first === undefined) continue;
    const condition = conditionOf(name, first.field, given);
    if (!condition.ok) return condition;
    conditions.push(condition.value);
  }
  return { ok: true, value: conditions };
};

const compare = (a: string | number, b: string | number): number => (typeof a === "number" && typeof b === "number" ? a - b : String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0);

/** Whether one document's metadata meet every condition: what the database's filter does, for the in-memory store and the checks after it. */
export const matchesWhere = (meta: Meta, conditions: readonly Condition[]): boolean =>
  conditions.every((c) => {
    const value = meta[c.field];
    if (value === undefined) return false;
    switch (c.op) {
      case "eq":
        return value === c.value;
      case "in":
        return c.values.includes(value as string | number);
      case "contains":
        return Array.isArray(value) && value.includes(c.value);
      case "range": {
        if (Array.isArray(value)) return false;
        const v = value as string | number;
        return (
          (c.gte === undefined || compare(v, c.gte) >= 0) &&
          (c.gt === undefined || compare(v, c.gt) > 0) &&
          (c.lte === undefined || compare(v, c.lte) <= 0) &&
          (c.lt === undefined || compare(v, c.lt) < 0)
        );
      }
    }
  });

/** Whether a document's interval holds the day; an unknown start (a migrated document its feeder has not described yet) or end is open. */
export const validOn = (document: { readonly valid_from?: string | undefined; readonly valid_to?: string | undefined }, day: string): boolean =>
  (document.valid_from === undefined || document.valid_from <= day) && (document.valid_to === undefined || day < document.valid_to);

/** Whether a stored document passes a filter. */
export const passes = (document: { readonly meta: Meta; readonly valid_from?: string | undefined; readonly valid_to?: string | undefined }, filter: DocumentFilter): boolean =>
  matchesWhere(document.meta, filter.conditions) && (filter.asOf === undefined || validOn(document, filter.asOf));
