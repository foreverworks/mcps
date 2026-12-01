/**
 * A replica on disk, built with the writer, holding invented files: the shapes
 * the tools must tell apart (a Doc with its export and text, a PDF, an image
 * with no text, an excluded file, a too large one, a failed export, awkward
 * names, two files with one name) and one older snapshot.
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Deps, DrivePort } from "../../../src/drive/app/ports.js";
import { DOCUMENT_MIME, FOLDER_MIME, SPREADSHEET_MIME } from "../../../src/drive/domain/entries.js";
import { openReplica } from "../../../src/drive/replica/reader.js";
import { countsOf, FORMAT_VERSION, type Manifest, type ManifestEntry, type Status } from "../../../src/drive/replica/store.js";
import { ensureLayout, publishManifest, putObject, putText, writeSnapshot, writeStatus } from "../../../src/drive/replica/writer.js";

export const NOW = new Date("2026-03-10T12:00:00Z");
export const ROOT_ID = "root0";
export const LONG_LINE = `${"a".repeat(60)}!`;
export const LONG_NAME = `${"deep-folder-name-".repeat(8)}.txt`;

type Spec = {
  readonly id: string;
  readonly name: string;
  readonly parent?: string;
  readonly mimeType?: string;
  readonly folder?: boolean;
  readonly state?: ManifestEntry["state"];
  readonly bytes?: string;
  readonly text?: string;
  readonly exportFormat?: string;
  readonly extraMd?: string;
  readonly modified?: string;
  readonly reason?: string;
};

export const SPECS: readonly Spec[] = [
  { id: "f-projects", name: "Projects", folder: true },
  { id: "f-alpha", name: "Alpha", parent: "f-projects", folder: true },
  { id: "f-archive", name: "Archive", folder: true },
  { id: "d-plan", name: "Plan", parent: "f-alpha", mimeType: DOCUMENT_MIME, bytes: "docx bytes of the plan", exportFormat: "docx", extraMd: "# Plan", text: "Project plan\nTODO: ship alpha\nlast line of the plan\n", modified: "2026-03-01T10:00:00Z" },
  { id: "p-report", name: "report.pdf", parent: "f-alpha", mimeType: "application/pdf", bytes: "%PDF fake report", text: "Quarterly report\nTODO: review numbers\n" },
  { id: "i-photo", name: "photo.png", parent: "f-alpha", mimeType: "image/png", bytes: "png bytes" },
  { id: "n-notes", name: "notes.md", parent: "f-alpha", mimeType: "text/markdown", bytes: "alpha notes\nBeta line\ngamma line\nTODO: call Ana\n", text: "alpha notes\nBeta line\ngamma line\nTODO: call Ana\n" },
  { id: "u-dup1", name: "dup.txt", parent: "f-alpha", mimeType: "text/plain", bytes: "first duplicate", text: "first duplicate\n" },
  { id: "u-dup2", name: "dup.txt", parent: "f-alpha", mimeType: "text/plain", bytes: "second duplicate", text: "second duplicate\n" },
  { id: "l-long", name: "lines.txt", parent: "f-alpha", mimeType: "text/plain", bytes: LONG_LINE, text: `${LONG_LINE}\n` },
  { id: "v-evil", name: "../evil", parent: "f-alpha", mimeType: "text/plain", bytes: "not a traversal", text: "not a traversal\n" },
  { id: "s-slash", name: "a/b", parent: "f-alpha", mimeType: "text/plain", bytes: "slash in a name", text: "slash in a name\n" },
  { id: "n-long", name: LONG_NAME, parent: "f-alpha", mimeType: "text/plain", bytes: "a long named file", text: "a long named file\n" },
  { id: "n-manifest", name: "MANIFEST.json", parent: "f-alpha", mimeType: "application/json", bytes: "{}", text: "{}\n" },
  { id: "x-excl", name: "secret.txt", parent: "f-archive", mimeType: "text/plain", state: "excluded", reason: "under an excluded path" },
  { id: "t-video", name: "video.mp4", parent: "f-archive", mimeType: "video/mp4", state: "too_large" },
  { id: "x-sheet", name: "Big sheet", parent: "f-archive", mimeType: SPREADSHEET_MIME, state: "export_failed", reason: "Drive would not export it: over 10 MB" },
  { id: "c-cafe", name: "Café menu.txt", parent: "f-projects", mimeType: "text/plain", bytes: "menu", text: "menu\n" },
];

const entryOf = async (root: string, spec: Spec): Promise<ManifestEntry> => {
  const folder = spec.folder === true;
  const parent = ROOT_ID === (spec.parent ?? ROOT_ID) ? ROOT_ID : (spec.parent as string);
  const parentSpec = SPECS.find((s) => s.id === parent);
  const parentPath = parentSpec === undefined ? "" : paths.get(parentSpec.id) ?? "";
  const path = parentPath === "" ? spec.name : `${parentPath}/${spec.name}`;
  paths.set(spec.id, path);
  const state = spec.state ?? "ok";
  const object = state === "ok" && spec.bytes !== undefined ? await putObject(root, Buffer.from(spec.bytes)) : null;
  const text = spec.text === undefined ? null : await putText(root, spec.text);
  const extra = spec.extraMd === undefined ? [] : [{ ...(await putObject(root, Buffer.from(spec.extraMd))), format: "md" }];
  return {
    id: spec.id,
    name: spec.name,
    path,
    parents: [parent],
    mimeType: folder ? FOLDER_MIME : (spec.mimeType ?? "text/plain"),
    folder,
    size: folder || spec.mimeType?.startsWith("application/vnd.google-apps.") === true ? null : spec.bytes === undefined ? 10 : Buffer.byteLength(spec.bytes),
    md5: null,
    sha256: null,
    modifiedTime: spec.modified ?? "2026-02-01T00:00:00Z",
    state,
    object,
    exportFormat: spec.exportFormat ?? null,
    extras: extra,
    text,
    ...(spec.reason === undefined ? {} : { reason: spec.reason }),
  };
};

const paths = new Map<string, string>();

export const buildReplica = async (): Promise<{ readonly root: string; readonly entries: readonly ManifestEntry[] }> => {
  const root = mkdtempSync(join(tmpdir(), "replica-fixture-"));
  await ensureLayout(root);
  paths.clear();
  const rootEntry: ManifestEntry = {
    id: ROOT_ID, name: "My Drive", path: "", parents: [], mimeType: FOLDER_MIME, folder: true, size: null, md5: null, sha256: null,
    modifiedTime: null, state: "ok", object: null, exportFormat: null, extras: [], text: null,
  };
  const entries = [rootEntry, ...(await Promise.all(SPECS.map((s) => entryOf(root, s))))];
  const manifest: Manifest = { version: FORMAT_VERSION, generatedAt: "2026-03-10T11:59:00Z", cursorAt: "2026-03-10T11:59:00Z", rootId: ROOT_ID, entries };
  await publishManifest(root, manifest);
  const status: Status = {
    version: FORMAT_VERSION, ok: true, phase: "steady", syncedAt: new Date(NOW.getTime() - 60_000).toISOString(), cursorAt: "2026-03-10T11:59:00Z",
    lastCycleAt: "2026-03-10T11:59:30Z", pending: 0, counts: countsOf(entries), intervalSeconds: 60,
  };
  await writeStatus(root, status);
  // An earlier day: the folder held only the plan.
  const older: Manifest = { ...manifest, generatedAt: "2026-03-01T23:00:00Z", entries: entries.filter((e) => ["f-projects", "f-alpha", "d-plan", ROOT_ID].includes(e.id) || e.id === "f-archive") };
  await writeSnapshot(root, "2026-03-01", older);
  await writeSnapshot(root, "2026-03-09", manifest);
  return { root, entries };
};

/** The port is never used except by tests that say so. */
export const unusedDrive = new Proxy({} as DrivePort, { get: (_t, name) => () => Promise.reject(new Error(`DrivePort.${String(name)} is not used here`)) });

export const depsFor = (
  root: string,
  { staleSeconds = 600, now = () => NOW, drive = unusedDrive, packMaxBytes = 1024 ** 3, grepDeadlineMs = 10_000 }: { staleSeconds?: number; now?: () => Date; drive?: DrivePort; packMaxBytes?: number; grepDeadlineMs?: number } = {},
): { readonly deps: Deps; readonly outbox: string } => {
  const outbox = mkdtempSync(join(tmpdir(), "replica-outbox-"));
  mkdirSync(outbox, { recursive: true });
  return {
    outbox,
    deps: {
      drive,
      grant: () => ({ source: "fake", detail: "test" }),
      readInput: undefined as never,
      downloads: { dir: outbox, save: async (dir, name) => join(dir, name) },
      replica: { store: openReplica(root, { staleSeconds, now }), packMaxBytes, grepDeadlineMs },
    },
  };
};
