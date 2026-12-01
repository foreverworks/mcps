import type { Deps } from "../../app/ports.js";
import { DOCUMENT_MIME, PRESENTATION_MIME, SPREADSHEET_MIME, shape } from "../../domain/entries.js";
import { asAppError, describeThrown, fail, inputError } from "../../domain/errors.js";
import { extractText } from "../extract.js";
import type { ManifestEntry } from "../store.js";
import { hasScope, open, replicaOf, type Scope, select, whyNotOk } from "./select.js";

export const DEFAULT_MAX_BYTES = 200_000;
export const MAX_MAX_BYTES = 2_000_000;
/** A file live reads from Drive is held whole in memory, so this is the most it takes. */
export const LIVE_MAX_BYTES = 50 * 1024 * 1024;

export type ReadManyArgs = Scope & { readonly maxBytes: number; readonly live: boolean; readonly asOf: string };

type Item = {
  readonly id: string;
  readonly path: string;
  readonly state: string;
  readonly text?: string;
  readonly bytes: number;
  readonly truncated: boolean;
  readonly error?: string;
};

/** The first `limit` bytes of a text, cut where a character starts. */
const head = (text: string, limit: number): { readonly text: string; readonly cut: boolean } => {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= limit) return { text, cut: false };
  let end = limit;
  while (end > 0 && ((buffer[end] as number) & 0xc0) === 0x80) end -= 1;
  return { text: buffer.subarray(0, end).toString("utf8"), cut: true };
};

const LIVE_EXPORTS: Readonly<Record<string, string>> = {
  [DOCUMENT_MIME]: "text/markdown",
  [SPREADSHEET_MIME]: "text/csv",
  [PRESENTATION_MIME]: "text/plain",
};

/** A file's text read from Drive now: a Google file by its text export, any other by its bytes through the extractor. */
const liveText = async (deps: Deps, file: { readonly id: string; readonly name: string; readonly mimeType: string; readonly size: number | null }): Promise<string> => {
  const exportMime = LIVE_EXPORTS[file.mimeType];
  if (exportMime !== undefined) return deps.drive.exportText(file.id, exportMime);
  if (file.mimeType.startsWith("application/vnd.google-apps.")) return fail(inputError(`a ${file.mimeType} has no text export`));
  if (file.size !== null && file.size > LIVE_MAX_BYTES) return fail(inputError(`it is ${file.size} bytes, over the 50 MB a live read takes; download_file saves it instead`));
  const text = await extractText(await deps.drive.download(file.id), { mimeType: file.mimeType, name: file.name });
  return text ?? fail(inputError("no text could be extracted from it"));
};

/** The text of many files in one call, in order, until a byte budget is spent. */
export const driveReadMany = async (deps: Deps, args: ReadManyArgs) => {
  if (!hasScope(args)) return fail(inputError("give ids, paths, or a path or folder_id (with a glob, if only some of its files): the files to read"));
  if (args.live && args.asOf.trim() !== "") return fail(inputError("live reads Drive as it is now, so it cannot be combined with as_of"));
  const { view, freshness } = await open(deps, args.asOf);
  replicaOf(deps);
  const { files, missing } = select(view, args);

  type Source = { readonly id: string; readonly path: string; readonly entry: ManifestEntry | undefined };
  const sources: Source[] = files.map(({ entry }) => ({ id: entry.id, path: entry.path, entry }));
  // A file that is new on Drive may not be in the replica yet: live asks Drive for it by id.
  const unknown: Item[] = [];
  for (const asked of missing) {
    if (args.live && (args.ids ?? []).includes(asked)) sources.push({ id: asked, path: "", entry: undefined });
    else unknown.push({ id: asked, path: "", state: "unknown", bytes: 0, truncated: false, error: "the replica holds no such file (pass live: true to ask Drive for an id)" });
  }

  const items: Item[] = [...unknown];
  const notRead: { id: string; path: string }[] = [];
  let used = 0;
  let spent = false;
  for (const source of sources) {
    if (spent) {
      notRead.push({ id: source.id, path: source.path });
      continue;
    }
    const entry = source.entry;
    let text: string | null = null;
    let problem: string | undefined;
    const state = entry?.state ?? "live";
    try {
      if (args.live) {
        const meta = entry === undefined ? (({ id, name, mimeType, bytes }) => ({ id, name, mimeType, size: bytes }))(shape(await deps.drive.get(source.id))) : { id: entry.id, name: entry.name, mimeType: entry.mimeType, size: entry.size };
        text = await liveText(deps, meta);
      } else if (entry === undefined) {
        problem = "no such file";
      } else if (entry.state !== "ok") {
        problem = `its content is not in the replica (${entry.state}): ${whyNotOk(entry)}; pass live: true to read it from Drive`;
      } else if (entry.text === null) {
        problem = "no text could be extracted from this file (an image or an archive, say); pass live: true to try Drive's own export";
      } else {
        text = await replicaOf(deps).store.text(entry);
      }
    } catch (thrown) {
      const error = asAppError(thrown);
      problem = error === undefined ? String(thrown).slice(0, 200) : describeThrown(thrown);
    }
    if (text === null) {
      items.push({ id: source.id, path: source.path || (entry?.path ?? ""), state, bytes: 0, truncated: false, error: problem ?? "no text" });
      continue;
    }
    const room = args.maxBytes - used;
    const cut = head(text, room);
    const bytes = Buffer.byteLength(cut.text, "utf8");
    used += bytes;
    items.push({ id: source.id, path: source.path || (entry?.path ?? ""), state, text: cut.text, bytes, truncated: cut.cut });
    if (cut.cut || used >= args.maxBytes) spent = true;
  }
  return {
    replica: freshness,
    source: args.live ? "drive" : "replica",
    files: items,
    bytes_returned: used,
    max_bytes: args.maxBytes,
    ...(notRead.length === 0 ? {} : { not_read: notRead, note: `the byte budget (${args.maxBytes}) ran out: call again with the files in not_read, or a larger max_bytes (at most ${MAX_MAX_BYTES})` }),
  };
};
