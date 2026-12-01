/**
 * What the replica should hold, worked out from what Drive says and what the
 * store already has. Pure: no I/O, no clock.
 *
 * The whole manifest is planned again on every cycle from the full item map,
 * not patched change by change. That is what makes every kind of change fall
 * out of one rule: a rename or a move changes paths and nothing else (the
 * object stays where its hash put it); a folder moved into an excluded subtree
 * takes its whole subtree's content out; one moved back out brings it back,
 * from the store when another file of the previous manifest holds the same
 * bytes (content is found by checksum through the entries that are `ok`), from
 * Drive otherwise. At tens of thousands of items a full plan takes
 * milliseconds.
 */
import { DOCUMENT_MIME, FOLDER_MIME, NATIVE_PREFIX, PRESENTATION_MIME, SPREADSHEET_MIME } from "../../domain/entries.js";
import type { Blob, ContentState, Extra, ManifestEntry } from "../store.js";
import type { Item } from "./api.js";

export const DRAWING_MIME = "application/vnd.google-apps.drawing";

/** How a Google file is kept: its main export, further renderings, and which one its text comes from. */
export type ExportPlan = {
  readonly main: { readonly format: string; readonly mimeType: string };
  readonly extras: readonly { readonly format: string; readonly mimeType: string }[];
  /** "main" to extract text from the main export, or the format of the extra that is the text itself. */
  readonly textFrom: string;
};

const OOXML = "application/vnd.openxmlformats-officedocument";

export const EXPORTS: Readonly<Record<string, ExportPlan>> = {
  [DOCUMENT_MIME]: { main: { format: "docx", mimeType: `${OOXML}.wordprocessingml.document` }, extras: [{ format: "md", mimeType: "text/markdown" }], textFrom: "md" },
  [SPREADSHEET_MIME]: { main: { format: "xlsx", mimeType: `${OOXML}.spreadsheetml.sheet` }, extras: [], textFrom: "main" },
  [PRESENTATION_MIME]: { main: { format: "pptx", mimeType: `${OOXML}.presentationml.presentation` }, extras: [], textFrom: "main" },
  [DRAWING_MIME]: { main: { format: "svg", mimeType: "image/svg+xml" }, extras: [], textFrom: "main" },
};

export type PlanConfig = {
  readonly rootId: string;
  readonly exclude: readonly (readonly string[])[];
  readonly maxFileBytes: number;
};

/** Content to fetch from Drive for one entry. */
export type Job =
  | { readonly kind: "download"; readonly entry: ManifestEntry }
  | { readonly kind: "export"; readonly entry: ManifestEntry; readonly plan: ExportPlan };

export type Plan = {
  readonly entries: readonly ManifestEntry[];
  readonly jobs: readonly Job[];
};

/** Content the store holds already, as earlier manifests describe it. */
export type Known = {
  /** By Drive's sha256 of the bytes (which is also the object's name). */
  readonly bySha256: ReadonlyMap<string, { readonly object: Blob; readonly text: Blob | null }>;
  /** By Drive's md5, for files Drive gives no sha256 for. */
  readonly byMd5: ReadonlyMap<string, { readonly object: Blob; readonly text: Blob | null }>;
  /** Each id's entry in the previous manifest. */
  readonly byId: ReadonlyMap<string, ManifestEntry>;
};

export const knownFrom = (entries: readonly ManifestEntry[]): Known => {
  const bySha256 = new Map<string, { object: Blob; text: Blob | null }>();
  const byMd5 = new Map<string, { object: Blob; text: Blob | null }>();
  const byId = new Map<string, ManifestEntry>();
  for (const entry of entries) {
    byId.set(entry.id, entry);
    if (entry.state !== "ok" || entry.object === null || entry.exportFormat !== null) continue;
    const held = { object: entry.object, text: entry.text };
    bySha256.set(entry.object.sha256, held);
    if (entry.md5) byMd5.set(entry.md5, held);
  }
  return { bySha256, byMd5, byId };
};

const same = (a: string, b: string): boolean => a.normalize("NFC") === b.normalize("NFC");

const startsWith = (path: readonly string[], prefix: readonly string[]): boolean =>
  prefix.length <= path.length && prefix.every((segment, i) => same(segment, path[i] as string));

/**
 * Every item's path under My Drive, or nothing for one whose ancestry does not
 * reach the root (shared with the user but not added to My Drive, or on a
 * shared drive). An item with several parents (Drive allowed it before 2020)
 * takes the first that reaches the root. A loop, which Drive should never
 * send, ends the walk rather than the process.
 */
export const pathsOf = (items: ReadonlyMap<string, Item>, rootId: string): ReadonlyMap<string, readonly string[]> => {
  const paths = new Map<string, readonly string[] | null>([[rootId, []]]);
  const walk = (id: string, seen: Set<string>): readonly string[] | null => {
    const known = paths.get(id);
    if (known !== undefined) return known;
    const item = items.get(id);
    if (item === undefined || seen.has(id)) return null;
    seen.add(id);
    let found: readonly string[] | null = null;
    for (const parent of item.parents) {
      const above = walk(parent, seen);
      if (above !== null) {
        found = [...above, item.name];
        break;
      }
    }
    paths.set(id, found);
    return found;
  };
  const result = new Map<string, readonly string[]>();
  for (const id of items.keys()) {
    const path = walk(id, new Set());
    if (path !== null && id !== rootId) result.set(id, path);
  }
  return result;
};

const isFolderMime = (mimeType: string): boolean => mimeType === FOLDER_MIME;

const base = (item: Item, path: readonly string[]): Omit<ManifestEntry, "state" | "object" | "exportFormat" | "extras" | "text" | "reason"> => ({
  id: item.id,
  name: item.name,
  path: path.join("/"),
  parents: item.parents,
  mimeType: item.mimeType,
  folder: isFolderMime(item.mimeType),
  size: item.size,
  md5: item.md5,
  sha256: item.sha256,
  modifiedTime: item.modifiedTime,
});

const metadataOnly = (item: Item, path: readonly string[], state: ContentState, reason?: string, exportFormat: string | null = null): ManifestEntry => ({
  ...base(item, path),
  state,
  object: null,
  exportFormat,
  extras: [],
  text: null,
  ...(reason === undefined ? {} : { reason }),
});

const PENDING = "its content has not been fetched yet";

/** One item's entry, and the job that would complete it. */
const planItem = (item: Item, path: readonly string[], config: PlanConfig, known: Known): { readonly entry: ManifestEntry; readonly job?: Job } => {
  if (isFolderMime(item.mimeType)) return { entry: metadataOnly(item, path, "ok") };
  if (config.exclude.some((prefix) => startsWith(path, prefix))) return { entry: metadataOnly(item, path, "excluded", "under a path DRIVE_REPLICA_EXCLUDE names") };
  const before = known.byId.get(item.id);

  if (item.mimeType.startsWith(NATIVE_PREFIX)) {
    const plan = EXPORTS[item.mimeType];
    if (plan === undefined) return { entry: metadataOnly(item, path, "export_failed", `Drive offers no export this replica keeps for ${item.mimeType}`) };
    // A Google file has no checksum: its modification time says whether the export is still current.
    if (before !== undefined && before.modifiedTime === item.modifiedTime && before.exportFormat === plan.main.format) {
      if (before.state === "ok") return { entry: { ...before, ...base(item, path) } };
      // Drive refused this version's export already; it is tried again when the file changes.
      if (before.state === "export_failed") return { entry: metadataOnly(item, path, "export_failed", before.reason, plan.main.format) };
    }
    const entry = metadataOnly(item, path, "pending", PENDING, plan.main.format);
    return { entry, job: { kind: "export", entry, plan } };
  }

  if (item.size !== null && item.size > config.maxFileBytes) {
    return { entry: metadataOnly(item, path, "too_large", `${item.size} bytes, over DRIVE_REPLICA_MAX_FILE_BYTES (${config.maxFileBytes})`) };
  }
  const held = (item.sha256 ? known.bySha256.get(item.sha256) : undefined) ?? (item.md5 ? known.byMd5.get(item.md5) : undefined);
  if (held !== undefined) return { entry: { ...metadataOnly(item, path, "ok"), object: held.object, text: held.text } };
  // Drive refused this version's download (it will not let this account have the file); tried again when the file changes.
  if (before?.state === "export_failed" && before.md5 === item.md5 && before.sha256 === item.sha256 && before.modifiedTime === item.modifiedTime) {
    return { entry: metadataOnly(item, path, "export_failed", before.reason) };
  }
  const entry = metadataOnly(item, path, "pending", PENDING);
  return { entry, job: { kind: "download", entry } };
};

export const plan = (items: ReadonlyMap<string, Item>, config: PlanConfig, known: Known): Plan => {
  const paths = pathsOf(items, config.rootId);
  const entries: ManifestEntry[] = [];
  const jobs: Job[] = [];
  for (const [id, path] of paths) {
    const item = items.get(id) as Item;
    const { entry, job } = planItem(item, path, config, known);
    entries.push(stripUndefined(entry));
    if (job) jobs.push(job);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.id < b.id ? -1 : 1));
  return { entries, jobs };
};

const stripUndefined = (entry: ManifestEntry): ManifestEntry => {
  if (entry.reason !== undefined) return entry;
  const { reason: _, ...rest } = entry;
  return rest;
};

/** An entry with its content in place. */
export const completed = (entry: ManifestEntry, object: Blob, extras: readonly Extra[], text: Blob | null): ManifestEntry => {
  const { reason: _, ...rest } = entry;
  return { ...rest, state: "ok", object, extras, text };
};

export const failed = (entry: ManifestEntry, state: ContentState, reason: string): ManifestEntry => ({ ...entry, state, object: null, extras: [], text: null, reason });
