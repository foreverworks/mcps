import { createHash, type Hash } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { finished } from "node:stream/promises";

/** One file of the export, as the job that imports it needs to know it. */
export type SqlFile = {
  readonly name: string;
  readonly bytes: number;
  /** SHA-256 of the file. */
  readonly sha256: string;
  readonly statements: number;
};

/** `data` and `diff` run to many files, numbered; the others are one file each. */
type Part = "schema" | "data" | "indexes" | "diff";
const NUMBERED: readonly Part[] = ["data", "diff"];

type Open = { readonly name: string; readonly part: string; readonly out: WriteStream; readonly hash: Hash; bytes: number; statements: number };

/**
 * SQL files written one statement at a time and never held in memory. The
 * schema is `schema.sql`, the indexes `indexes.sql`, and the data
 * `data-0001.sql`, `data-0002.sql`... (and a diff's `diff-0001.sql`...): a new
 * one starts when one would pass `maxBytes`. A statement is one line, so a tool that applies a file a
 * line at a time (D1's `exec`) reads it as the import API does.
 */
export const makeSqlFiles = (dir: string, options: { readonly maxBytes: number }) => {
  const files: SqlFile[] = [];
  let current: Open | undefined;
  const numbered: Record<string, number> = {};

  const open = async (part: Part): Promise<Open> => {
    await mkdir(dir, { recursive: true });
    const n = (numbered[part] = (numbered[part] ?? 0) + 1);
    const name = NUMBERED.includes(part) ? `${part}-${String(n).padStart(4, "0")}.sql` : `${part}.sql`;
    return { name, part, out: createWriteStream(join(dir, name)), hash: createHash("sha256"), bytes: 0, statements: 0 };
  };

  const close = async (): Promise<void> => {
    const done = current;
    if (done === undefined) return;
    current = undefined;
    done.out.end();
    await finished(done.out);
    files.push({ name: done.name, bytes: done.bytes, sha256: done.hash.digest("hex"), statements: done.statements });
  };

  return {
    /** Appends one statement (without its semicolon or newline) to the file of `part`, starting the next file when the part changes or a data file is full. */
    statement: async (part: Part, text: string): Promise<void> => {
      const chunk = Buffer.from(`${text};\n`);
      if (current !== undefined && (current.part !== part || (NUMBERED.includes(part) && current.bytes + chunk.length > options.maxBytes))) await close();
      current ??= await open(part);
      current.hash.update(chunk);
      current.bytes += chunk.length;
      current.statements++;
      if (!current.out.write(chunk)) await once(current.out, "drain");
    },
    finish: async (): Promise<readonly SqlFile[]> => {
      await close();
      return files;
    },
  };
};
