import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

/**
 * Writes a data object and the pointer to it, as the Workers data convention
 * says: `<dir>/<server>.<ext>.gz` (the bytes, gzipped) and `<dir>/pointer.json`
 * without `key`, which the job fills in when it uploads.
 *
 * TODO: switch to `writeDataObject` from @foreverworks/mcp-kit, which has this
 * signature, once the kit ships it; then delete this file.
 */

export type WriteDataObject = {
  readonly dir: string;
  readonly server: string;
  readonly format: string;
  readonly ext: string;
  readonly bytes: Uint8Array;
  readonly source: Readonly<Record<string, unknown>>;
};

export type WrittenDataObject = { readonly dataPath: string; readonly pointerPath: string; readonly sha256: string; readonly stored: number; readonly bytes: number };

export const writeDataObject = async ({ dir, server, format, ext, bytes, source }: WriteDataObject): Promise<WrittenDataObject> => {
  await mkdir(dir, { recursive: true });
  const stored = gzipSync(bytes, { level: 9 });
  const sha256 = createHash("sha256").update(stored).digest("hex");
  const dataPath = join(dir, `${server}.${ext}.gz`);
  const pointerPath = join(dir, "pointer.json");
  await writeFile(dataPath, stored);
  await writeFile(pointerPath, `${JSON.stringify({ format, built_at: new Date().toISOString(), bytes: bytes.length, sha256, source }, null, 2)}\n`);
  return { dataPath, pointerPath, sha256, stored: stored.length, bytes: bytes.length };
};
