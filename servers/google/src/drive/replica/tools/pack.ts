import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { finished } from "node:stream/promises";

import { resolveSaveDir } from "@foreverworks/mcp-kit";
import { Zip, ZipDeflate, ZipPassThrough } from "fflate";

import type { Deps } from "../../app/ports.js";
import { downloadName } from "../../domain/download.js";
import { configError, fail, inputError } from "../../domain/errors.js";
import type { ManifestEntry } from "../store.js";
import { open, replicaOf, safeSegment, type Scope, select, whyNotOk } from "./select.js";
import * as tar from "./tar.js";

export const PACK_FORMATS = ["zip", "tar"] as const;
export type PackFormat = (typeof PACK_FORMATS)[number];

export const MANIFEST_NAME = "MANIFEST.json";

export type PackArgs = Scope & {
  readonly format: PackFormat;
  readonly saveDir: string;
  readonly filename: string;
  readonly asOf: string;
};

/** A name for a file as the archive holds it: its sanitised name, with a Google file's export format as its extension. */
const archiveLabel = (entry: ManifestEntry): string => {
  const name = safeSegment(entry.name);
  const ext = entry.state === "ok" && entry.exportFormat !== null ? entry.exportFormat : undefined;
  return safeSegment(ext === undefined || name.toLowerCase().endsWith(`.${ext}`) ? name : `${name}.${ext}`);
};

type Packable = { readonly entry: ManifestEntry; readonly arch: string; readonly file: string; readonly bytes: number };

/** A sink that counts and hashes what it writes, and holds the writer back while the disk catches up. */
const sinkOf = (path: string) => {
  const stream = createWriteStream(path, { flags: "wx" });
  const hash = createHash("sha256");
  let bytes = 0;
  const failed = new Promise<never>((_, reject) => stream.once("error", reject));
  failed.catch(() => undefined);
  return {
    write: async (chunk: Uint8Array): Promise<void> => {
      hash.update(chunk);
      bytes += chunk.length;
      if (!stream.write(chunk)) await Promise.race([once(stream, "drain"), failed]);
    },
    close: async () => {
      stream.end();
      await Promise.race([finished(stream), failed]);
      return { bytes, sha256: hash.digest("hex") };
    },
    abort: () => stream.destroy(),
  };
};

/** A file's bytes in chunks, checked against the SHA-256 and size the manifest gives them: a damaged object stops the archive. */
async function* verified(file: string, blob: { readonly sha256: string; readonly bytes: number }): AsyncGenerator<Uint8Array> {
  const hash = createHash("sha256");
  let seen = 0;
  for await (const chunk of createReadStream(file, { highWaterMark: 256 * 1024 }) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    seen += chunk.length;
    yield chunk;
  }
  if (seen !== blob.bytes || hash.digest("hex") !== blob.sha256) fail(configError(`the replica's object ${blob.sha256} is damaged: its bytes are not the ones the manifest names`));
}

const COMPRESSIBLE = /^(text\/|application\/(json|xml|javascript)|image\/svg)/;

const writeZip = async (sink: ReturnType<typeof sinkOf>, manifest: Uint8Array, packable: readonly Packable[]): Promise<void> => {
  let pending: Promise<void> = Promise.resolve();
  let problem: unknown;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => (finish = resolve));
  const zip = new Zip((error, chunk, final) => {
    if (error) problem = error;
    else pending = pending.then(() => sink.write(chunk));
    if (final) void pending.then(finish, finish);
  });
  const stamp = (modified: string | null): number => {
    const time = modified === null ? Date.now() : Date.parse(modified);
    return Math.max(Number.isNaN(time) ? Date.now() : time, Date.UTC(1980, 0, 1));
  };
  const add = async (name: string, mtime: number, compress: boolean, chunks: AsyncIterable<Uint8Array> | Uint8Array): Promise<void> => {
    const part = compress ? new ZipDeflate(name, { level: 6 }) : new ZipPassThrough(name);
    part.mtime = mtime;
    zip.add(part);
    if (chunks instanceof Uint8Array) part.push(chunks, true);
    else {
      for await (const chunk of chunks) {
        part.push(chunk, false);
        await pending;
      }
      part.push(new Uint8Array(0), true);
    }
    await pending;
    if (problem !== undefined) throw problem;
  };
  await add(MANIFEST_NAME, Date.now(), true, manifest);
  for (const item of packable) {
    await add(item.arch, stamp(item.entry.modifiedTime), COMPRESSIBLE.test(item.entry.mimeType), verified(item.file, item.entry.object as { sha256: string; bytes: number }));
  }
  zip.end();
  await done;
  if (problem !== undefined) throw problem;
};

const writeTar = async (sink: ReturnType<typeof sinkOf>, manifest: Uint8Array, packable: readonly Packable[]): Promise<void> => {
  await sink.write(tar.header({ name: MANIFEST_NAME, size: manifest.length, mtime: Math.floor(Date.now() / 1000) }));
  await sink.write(manifest);
  await sink.write(new Uint8Array(tar.padding(manifest.length)));
  for (const item of packable) {
    const blob = item.entry.object as { sha256: string; bytes: number };
    const time = item.entry.modifiedTime === null ? Date.now() : Date.parse(item.entry.modifiedTime);
    await sink.write(tar.header({ name: item.arch, size: blob.bytes, mtime: Math.floor((Number.isNaN(time) ? Date.now() : time) / 1000) }));
    for await (const chunk of verified(item.file, blob)) await sink.write(chunk);
    await sink.write(new Uint8Array(tar.padding(blob.bytes)));
  }
  await sink.write(tar.TAR_END);
};

const stampOf = (now: Date): string => now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");

/**
 * A folder or a list of files from the replica as one zip or tar in the
 * downloads folder, with a MANIFEST.json at its top that lists every item
 * selected, packed or not. Names inside come only from sanitised name
 * segments, and every file's bytes are read through the store and checked
 * against the SHA-256 the manifest gives.
 */
export const drivePack = async (deps: Deps, args: PackArgs) => {
  const downloads = deps.downloads ?? fail(configError("this server has no folder to save downloads in (DRIVE_DOWNLOADS_DIR)"));
  const ids = args.ids ?? [];
  const named = (args.path ?? "").trim() !== "" || (args.folderId ?? "").trim() !== "";
  if (ids.length > 0 && (named || (args.paths?.length ?? 0) > 0)) return fail(inputError("give a folder (path or folder_id) or ids, not both"));
  if (ids.length === 0 && !named && (args.glob?.length ?? 0) === 0) return fail(inputError("name what to pack: a folder (path or folder_id, with a glob for some of its files) or a list of ids"));
  const where = resolveSaveDir(downloads.dir, args.saveDir);
  if (!where.ok) return fail(inputError(where.reason));

  const { view, freshness } = await open(deps, args.asOf);
  const { store, packMaxBytes } = replicaOf(deps);
  const { files, missing } = select(view, args, {
    wrap: ids.length > 0,
    label: (entry) => archiveLabel(entry),
    reserved: new Set([MANIFEST_NAME]),
  });
  if (files.length === 0) return fail(inputError(missing.length > 0 ? `the replica holds none of ${missing.slice(0, 5).join(", ")}` : "no file matched: nothing to pack"));

  const packable: Packable[] = [];
  const skipped: { id: string; path: string; state: string; reason: string }[] = [];
  const skip = (entry: ManifestEntry, reason: string): void => void skipped.push({ id: entry.id, path: entry.path, state: entry.state, reason });
  for (const { entry, arch } of files) {
    if (entry.state !== "ok" || entry.object === null) {
      skip(entry, entry.state === "ok" ? "it has no stored content" : whyNotOk(entry));
      continue;
    }
    const file = store.objectFile(entry.object);
    const onDisk = await stat(file).catch(() => undefined);
    if (onDisk === undefined || onDisk.size !== entry.object.bytes) {
      skip(entry, onDisk === undefined ? "its content is missing from the replica" : "its content on disk is not the size the manifest gives");
      continue;
    }
    packable.push({ entry, arch, file, bytes: entry.object.bytes });
  }
  const total = packable.reduce((sum, item) => sum + item.bytes, 0);
  if (total > packMaxBytes) {
    return fail(inputError(`these ${packable.length} files hold ${total} bytes, over the ${packMaxBytes} a pack may hold (DRIVE_REPLICA_PACK_MAX_BYTES): narrow the folder or the glob`));
  }

  const archiveOf = new Map(packable.map((item) => [item.entry.id, item.arch]));
  const manifest = Buffer.from(
    JSON.stringify(
      {
        replica: freshness,
        packed: packable.length,
        items: files.map(({ entry }) => ({
          id: entry.id,
          path: entry.path,
          archive_path: archiveOf.get(entry.id) ?? null,
          mimeType: entry.mimeType,
          md5: entry.md5,
          sha256: entry.sha256,
          size: entry.size,
          modified: entry.modifiedTime,
          state: entry.state,
          object: entry.object,
          ...(entry.exportFormat === null ? {} : { exportFormat: entry.exportFormat }),
        })),
      },
      null,
      2,
    ),
    "utf8",
  );

  const name = downloadName(args.filename.trim() || `drive-pack-${stampOf(new Date())}`, args.format);
  const target = join(where.dir, name);
  const temp = join(where.dir, `.${name}.${randomBytes(6).toString("hex")}.part`);
  await mkdir(where.dir, { recursive: true });
  const sink = sinkOf(temp);
  try {
    await (args.format === "zip" ? writeZip(sink, manifest, packable) : writeTar(sink, manifest, packable));
    const written = await sink.close();
    await rename(temp, target);
    return {
      replica: freshness,
      path: target,
      format: args.format,
      bytes: written.bytes,
      sha256: written.sha256,
      files_packed: packable.length,
      bytes_packed: total,
      skipped,
      ...(missing.length > 0 ? { not_in_replica: missing } : {}),
    };
  } catch (thrown) {
    sink.abort();
    await rm(temp, { force: true });
    throw thrown;
  }
};
