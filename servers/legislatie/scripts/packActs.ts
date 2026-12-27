/**
 * The dataset's rows as the parts of a pack (src/infra/pack.ts). Everything that could make an answer wrong or leave
 * something out is checked here, where it stops the build and the acts served stay the ones from the night before;
 * what is only less than complete, and what the server says by itself in its answers, comes back as a warning.
 */
import { createHash } from "node:crypto";

import type { PackPart } from "@foreverworks/mcp-kit";

import { CODES } from "../src/domain/acts.js";
import { articleNumber } from "../src/domain/articles.js";
import type { HeldUnit, Passage } from "../src/domain/held.js";
import type { HeldAct } from "../src/domain/heldActs.js";
import { DIVISION_KINDS, type Division, type DivisionKind, type Version } from "../src/domain/types.js";
import { ACTS_PART, type HistoryPart, historyPart, type NowPart, nowPart, OPEN_END, type OrdersPart, ordersPart, type Own, type OwnPart, ownPart, PACK_FORMAT, type Register, type UnitVersion } from "../src/infra/pack.js";
import type { ActRow, ArticleRow, ConsolidationRow, Rows } from "./dataset.js";

/** The most a history part holds, as JSON: what a reader has in memory at once besides the text it is putting together. */
export const HISTORY_BLOCK_BYTES = 2_000_000;

const utf8 = new TextEncoder();
const json = (value: unknown): Uint8Array => utf8.encode(JSON.stringify(value));
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const refuse = (what: string): never => {
  throw new Error(what);
};

/** Where a title splits into the unit's label and its name: at the first " - " whose left side is the label. */
const splitTitle = (title: string, isLabel: (left: string) => boolean): readonly [label: string, name: string] | undefined => {
  if (isLabel(title)) return [title, ""];
  for (let at = title.indexOf(" - "); at !== -1; at = title.indexOf(" - ", at + 1)) {
    if (isLabel(title.slice(0, at))) return [title.slice(0, at), title.slice(at + 3)];
  }
  return undefined;
};

/** One row of articles.parquet as the unit it was published from. */
export const unitOf = (row: ArticleRow): HeldUnit => {
  const what = `${row.file} from ${row.valid_from}`;
  if (sha256(row.text) !== row.sha256) refuse(`${what}: the text is not the one its sha256 is of`);
  const { title, path, notes } = row;
  if (row.text !== title && !row.text.startsWith(`${title}\n\n`)) refuse(`${what}: the text does not begin with its title`);
  const text = row.text.slice(title.length + 2);
  if (row.kind === "article") {
    const split = splitTitle(title, (left) => articleNumber(left) === row.article) ?? refuse(`${what}: "${title}" is not the title of article ${row.article}`);
    return { kind: "article", number: row.article, label: split[0], heading: split[1], text, notes, path };
  }
  if (row.kind === "point") {
    if (!title.endsWith(`punctul ${row.article}`)) refuse(`${what}: "${title}" is not the title of point ${row.article}`);
    // The dataset keeps a point's number, not its label: the label is that number as recorded, with nothing added to it.
    // Most pages write it with a dot ("19."), some without ("19^1", "102^1" and "120" in the Normele metodologice of the
    // Codul fiscal): a dot added to all would be wrong for those, so none is.
    return { kind: "point", number: row.article, label: row.article, text, notes, path };
  }
  if (row.kind === "annex") {
    const split = splitTitle(title, (left) => left === row.article) ?? refuse(`${what}: "${title}" is not the title of the annex ${row.article}`);
    return { kind: "annex", label: split[0], name: split[1], text, notes, path };
  }
  return refuse(`${what}: "${row.kind}" is not a kind of unit`);
};

const parsed = (row: ConsolidationRow, column: "divisions" | "passages" | "versions"): readonly Record<string, unknown>[] | null => {
  const raw = row[column];
  if (raw === null) return null;
  const value = JSON.parse(raw) as unknown;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "object" || item === null)) return refuse(`${row.code} on ${row.consolidation}: ${column} is not a list`);
  return value as readonly Record<string, unknown>[];
};

const text = (value: unknown, what: string): string => (typeof value === "string" ? value : refuse(`${what} is not text`));
const texts = (value: unknown, what: string): readonly string[] => (Array.isArray(value) ? value.map((item) => text(item, what)) : refuse(`${what} is not a list`));
const whole = (value: unknown, what: string): number => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : refuse(`${what} is not a whole number`));
const day = (value: unknown, what: string): string => (/^\d{4}-\d{2}-\d{2}$/.test(text(value, what)) ? (value as string) : refuse(`${what} is not a day`));

const divisionOf = (value: Record<string, unknown>, what: string): Division => {
  const kind = DIVISION_KINDS.includes(value["kind"] as DivisionKind) ? (value["kind"] as DivisionKind) : refuse(`${what} has a division of an unknown kind, ${String(value["kind"])}`);
  const article = (key: "firstArticle" | "lastArticle"): string | undefined => (value[key] === undefined || value[key] === null ? undefined : text(value[key], `${what}: ${key}`));
  return {
    kind,
    label: text(value["label"], `${what}: a division's label`),
    name: text(value["name"], `${what}: a division's name`),
    depth: whole(value["depth"], `${what}: a division's depth`),
    firstArticle: article("firstArticle"),
    lastArticle: article("lastArticle"),
  };
};

const passageOf = (value: Record<string, unknown>, what: string): Passage => {
  const list = value["list"];
  if (list !== "points" && list !== "annexes") return refuse(`${what}: a passage stands in no known list`);
  const of = (key: string): string => text(value[key], `${what}: a passage's ${key}`);
  return {
    list,
    position: whole(value["position"], `${what}: a passage's position`),
    kind: of("kind"),
    number: of("number"),
    label: of("label"),
    name: of("name"),
    path: texts(value["path"], `${what}: a passage's path`),
    text: of("text"),
    notes: texts(value["notes"], `${what}: a passage's notes`),
  };
};

const formOf = (row: ConsolidationRow): Own["form"] | undefined =>
  row.form === null ? undefined : row.form === "consolidated" || row.form === "basic" ? row.form : refuse(`${row.code} on ${row.consolidation}: "${row.form}" is not a form`);

/** What a consolidation has besides its units; null unless all of it was recorded. */
export const ownOf = (row: ConsolidationRow): Own | null => {
  const what = `${row.code} on ${row.consolidation}`;
  const divisions = parsed(row, "divisions");
  const passages = parsed(row, "passages");
  const form = formOf(row);
  if (row.title === null || row.preamble === null || divisions === null || passages === null || form === undefined) return null;
  return { title: row.title, form, preamble: row.preamble, divisions: divisions.map((d) => divisionOf(d, what)), passages: passages.map((p) => passageOf(p, what)) };
};

const listedOf = (row: ConsolidationRow): readonly Version[] | undefined =>
  parsed(row, "versions")
    ?.map((v): Version => ({ docId: whole(v["document_id"], `${row.code}: a listed consolidation's document_id`), consolidatedOn: day(v["consolidated_on"], `${row.code}: a listed consolidation's day`) }))
    .sort((a, b) => (a.consolidatedOn < b.consolidatedOn ? 1 : a.consolidatedOn > b.consolidatedOn ? -1 : 0));

type Slot = { readonly file: number; readonly from: string; readonly to: string | null; readonly unit: HeldUnit; used: boolean };

const inForceOn = (slot: { readonly from: string; readonly to: string | null }, date: string): boolean => slot.from <= date && (slot.to === null || slot.to > date);

/** One act's parts, its line in the register, and what is worth a look. */
const packAct = (act: ActRow, consolidations: readonly ConsolidationRow[], articles: readonly ArticleRow[]): { readonly entry: HeldAct; readonly parts: readonly PackPart[]; readonly warnings: readonly string[]; readonly whole: boolean } => {
  const { code } = act;
  const warnings: string[] = [];
  const rows = [...consolidations].sort((a, b) => (a.consolidation < b.consolidation ? 1 : -1));
  const newest = rows[0] ?? refuse(`${code} has no consolidation`);
  if (newest.consolidation !== act.consolidation) refuse(`${code}: the newest consolidation is of ${newest.consolidation}, and acts.parquet says ${act.consolidation}`);
  if (new Set(rows.map((row) => row.consolidation)).size !== rows.length) refuse(`${code} has two consolidations of one day`);
  if (articles.length === 0) refuse(`${code} has no units`);

  const files: string[] = [];
  const slots = new Map<string, Slot[]>();
  for (const row of articles) {
    const file = row.file.slice(row.file.lastIndexOf("/") + 1);
    const known = slots.get(file);
    const index = known?.[0]?.file ?? files.push(file) - 1;
    const slot: Slot = { file: index, from: row.valid_from, to: row.valid_to, unit: unitOf(row), used: false };
    if (known === undefined) slots.set(file, [slot]);
    else known.push(slot);
  }
  const all = [...slots.values()].flat();

  const slotsOn = ({ consolidation: date, units }: ConsolidationRow): readonly Slot[] => {
    if (units.length === 0) refuse(`${code} on ${date} lists no units`);
    if (new Set(units).size !== units.length) refuse(`${code} on ${date} lists a unit twice`);
    return units.map((file) => {
      const there = (slots.get(file) ?? []).filter((slot) => inForceOn(slot, date));
      const [slot] = there;
      if (slot === undefined || there.length !== 1) return refuse(`${code} on ${date}: ${file} is listed, and has ${there.length} texts that day`);
      slot.used = true;
      return slot;
    });
  };
  const orders: Record<string, readonly number[]> = {};
  const unlisted: string[] = [];
  for (const row of rows) {
    const chosen = new Set(slotsOn(row));
    orders[row.consolidation] = [...chosen].map((slot) => slot.file);
    const extra = all.filter((slot) => inForceOn(slot, row.consolidation) && !chosen.has(slot));
    if (extra.length > 0) unlisted.push(`${row.consolidation} (${extra.map((slot) => files[slot.file]).slice(0, 3).join(", ")})`);
  }
  if (unlisted.length > 0) warnings.push(`${code}: units dated in force and not in that day's list, left out as the list says: ${unlisted.join("; ")}`);

  const now = slotsOn(newest);
  const inNow = new Set(now);
  const versionOf = (slot: Slot): UnitVersion => [slot.file, slot.from, slot.to, slot.unit];
  const own = ownOf(newest);
  const parts: PackPart[] = [
    { name: nowPart(code), bytes: json({ part: nowPart(code), date: newest.consolidation, own, units: now.map(versionOf) } satisfies NowPart) },
    { name: ordersPart(code), bytes: json({ part: ordersPart(code), files, orders } satisfies OrdersPart) },
  ];

  const end = (slot: Slot): string => slot.to ?? OPEN_END;
  const history = all.filter((slot) => slot.used && !inNow.has(slot)).sort((a, b) => (end(a) !== end(b) ? (end(a) < end(b) ? 1 : -1) : a.from !== b.from ? (a.from < b.from ? 1 : -1) : a.file - b.file));
  const blocks: Slot[][] = [];
  let size = HISTORY_BLOCK_BYTES;
  for (const slot of history) {
    const bytes = json(versionOf(slot)).length + 1;
    if (size + bytes > HISTORY_BLOCK_BYTES) {
      blocks.push([]);
      size = 100;
    }
    blocks.at(-1)?.push(slot);
    size += bytes;
  }
  blocks.forEach((block, index) => {
    const name = historyPart(code, index);
    const from = block.map((slot) => slot.from).reduce((a, b) => (a < b ? a : b));
    const to = block.map(end).reduce((a, b) => (a > b ? a : b));
    parts.push({ name, bytes: json({ part: name, units: block.map(versionOf) } satisfies HistoryPart), about: { from, to } });
  });
  for (const row of rows.slice(1)) {
    const then = ownOf(row);
    if (then !== null) parts.push({ name: ownPart(code, row.consolidation), bytes: json({ part: ownPart(code, row.consolidation), own: then } satisfies OwnPart) });
  }

  const listed = listedOf(newest);
  if (listed !== undefined) {
    const days = new Set(rows.map((row) => row.consolidation));
    const unheld = listed.map((version) => version.consolidatedOn).filter((date) => !days.has(date));
    const dropped = listed.length === 0 ? [] : [...days].filter((date) => !listed.some((version) => version.consolidatedOn === date));
    if (unheld.length > 0) warnings.push(`${code}: listed by the portal and not held, and the answers they touch say so: ${unheld.join(", ")}`);
    if (dropped.length > 0) warnings.push(`${code}: held and no longer listed by the portal, so as_of does not choose them: ${dropped.join(", ")}`);
  }
  const known = CODES.find((entry) => entry.key === code);
  if (known !== undefined && known.docId !== act.document_id) warnings.push(`${code}: document ${act.document_id} here, and ${known.docId} in the server's list of codes`);

  const form = formOf(newest);
  const edition = createHash("sha256");
  for (const part of parts) edition.update(part.bytes);
  const entry: HeldAct = {
    key: code,
    name: act.name,
    act: act.act,
    ...(newest.title === null ? {} : { title: newest.title }),
    ...(form === undefined ? {} : { form }),
    docId: act.document_id,
    checkedAt: act.checked_at,
    edition: edition.digest("hex").slice(0, 12),
    held: rows.map((row) => ({ date: row.consolidation, docId: row.document_id })),
    ...(listed === undefined ? {} : { listed }),
  };
  return { entry, parts, warnings, whole: own !== null };
};

const grouped = <T extends { readonly code: string }>(rows: readonly T[]): ReadonlyMap<string, readonly T[]> => {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(row.code);
    if (group === undefined) groups.set(row.code, [row]);
    else group.push(row);
  }
  return groups;
};

export type Packed = { readonly register: Register; readonly parts: readonly PackPart[]; readonly warnings: readonly string[] };

/** Every act's parts, the register first. */
export const packActs = (rows: Rows, revision: string): Packed => {
  const keys = new Set(rows.acts.map((act) => act.code));
  if (keys.size !== rows.acts.length) refuse("acts.parquet names an act twice");
  if (new Set(rows.acts.map((act) => act.document_id)).size !== rows.acts.length) refuse("two acts have one document id");
  const consolidations = grouped(rows.consolidations);
  const articles = grouped(rows.articles);
  const strays = [...new Set([...consolidations.keys(), ...articles.keys()])].filter((code) => !keys.has(code));
  if (strays.length > 0) refuse(`acts.parquet does not name ${strays.join(", ")}`);
  const packed = [...rows.acts].sort((a, b) => (a.code < b.code ? -1 : 1)).map((act) => packAct(act, consolidations.get(act.code) ?? [], articles.get(act.code) ?? []));
  const register: Register = { part: ACTS_PART, format: PACK_FORMAT, revision, acts: packed.map(({ entry }) => entry) };
  const without = (what: string, acts: readonly { readonly entry: HeldAct }[]): readonly string[] => (acts.length === 0 ? [] : [`${what} not recorded for ${acts.length} acts, and their answers say so: ${acts.map(({ entry }) => entry.key).join(", ")}`]);
  const warnings = [
    ...without("the portal's list of consolidations is", packed.filter(({ entry }) => entry.listed === undefined)),
    ...without("the title, divisions and text outside the units are", packed.filter(({ whole: known }) => !known)),
    ...packed.flatMap((act) => act.warnings),
  ];
  return { register, parts: [{ name: ACTS_PART, bytes: json(register) }, ...packed.flatMap(({ parts }) => parts)], warnings };
};

/** The live pointer, as far as a build compares itself with it. */
export type Current = { readonly format?: unknown; readonly built_at?: unknown; readonly source?: { readonly revision?: unknown; readonly acts?: unknown; readonly consolidations?: unknown } };

/** What the copy being served has more of than the new one would; undefined when nothing. */
export const fewerThan = (current: Current | undefined, counts: { readonly acts: number; readonly consolidations: number }): string | undefined => {
  const lost = (["acts", "consolidations"] as const).flatMap((what) => {
    const before = current?.source?.[what];
    return typeof before === "number" && counts[what] < before ? [`${counts[what]} ${what}, and the copy being served has ${before}`] : [];
  });
  return lost.length === 0 ? undefined : lost.join("; ");
};
