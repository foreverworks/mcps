/**
 * The dataset the hosted server's acts come from (foreverworks/surse-oficiale-ro on the Hugging Face Hub, public, no
 * credential), read at one revision: `main` is resolved to its commit first and every file is taken from that commit,
 * so the three files always agree.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";

export const DATASET = "foreverworks/surse-oficiale-ro";
const HUB = "https://huggingface.co";
const USER_AGENT = "foreverworks-mcps/legislatie";
const REQUEST_TIMEOUT_MS = 120_000;
const MAX_FILE_BYTES = 200 * 1024 * 1024;

export type ActRow = { readonly code: string; readonly name: string; readonly act: string; readonly consolidation: string; readonly document_id: number; readonly checked_at: string | null };
export type ConsolidationRow = {
  readonly code: string;
  readonly consolidation: string;
  readonly document_id: number;
  readonly title: string | null;
  readonly preamble: string | null;
  readonly units: readonly string[];
  /** JSON, as are `passages` and `versions`; null for a consolidation read before they were recorded. */
  readonly divisions: string | null;
  readonly passages: string | null;
  readonly form: string | null;
  readonly versions: string | null;
};
export type ArticleRow = {
  readonly code: string;
  readonly kind: string;
  readonly article: string;
  readonly path: readonly string[];
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly title: string;
  readonly text: string;
  readonly notes: readonly string[];
  readonly sha256: string;
  readonly file: string;
};
export type Rows = { readonly acts: readonly ActRow[]; readonly consolidations: readonly ConsolidationRow[]; readonly articles: readonly ArticleRow[] };

const FILES = { acts: "legislatie/acts.parquet", consolidations: "legislatie/consolidations.parquet", articles: "legislatie/articles.parquet" } as const;
export type DatasetFile = keyof typeof FILES;
/** The files' bytes and the revision they are of. */
export type Files = { readonly revision: string; readonly read: (name: DatasetFile) => Promise<Uint8Array> };

/** What a column holds; `nullable` ones may be null, and every other null is a failure. */
type Kind = "text" | "integer" | "day" | "time" | "texts";
type Column = { readonly kind: Kind; readonly nullable?: boolean };
const COLUMNS: { readonly [F in DatasetFile]: Readonly<Record<string, Column>> } = {
  acts: { code: { kind: "text" }, name: { kind: "text" }, act: { kind: "text" }, consolidation: { kind: "day" }, document_id: { kind: "integer" }, checked_at: { kind: "time", nullable: true } },
  consolidations: {
    code: { kind: "text" },
    consolidation: { kind: "day" },
    document_id: { kind: "integer" },
    title: { kind: "text", nullable: true },
    preamble: { kind: "text", nullable: true },
    units: { kind: "texts" },
    divisions: { kind: "text", nullable: true },
    passages: { kind: "text", nullable: true },
    form: { kind: "text", nullable: true },
    versions: { kind: "text", nullable: true },
  },
  articles: {
    code: { kind: "text" },
    kind: { kind: "text" },
    article: { kind: "text" },
    path: { kind: "texts" },
    valid_from: { kind: "day" },
    valid_to: { kind: "day", nullable: true },
    title: { kind: "text" },
    text: { kind: "text" },
    notes: { kind: "texts" },
    sha256: { kind: "text" },
    file: { kind: "text" },
  },
};

const valueOf = (value: unknown, kind: Kind): unknown => {
  switch (kind) {
    case "text":
      return typeof value === "string" ? value : undefined;
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value) ? value : typeof value === "bigint" ? Number(value) : undefined;
    case "day":
      return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString().slice(0, 10) : undefined;
    case "time":
      return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : undefined;
    case "texts":
      return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;
  }
};

/** One file's rows, each column checked: a column that is missing or holds something else fails by its name. */
const rowsOf = async (name: DatasetFile, bytes: Uint8Array): Promise<readonly Record<string, unknown>[]> => {
  const file = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const columns = COLUMNS[name];
  const rows = await parquetReadObjects({ file, compressors, columns: Object.keys(columns) });
  if (rows.length === 0) throw new Error(`${FILES[name]} holds no rows`);
  return rows.map((row, index) =>
    Object.fromEntries(
      Object.entries(columns).map(([column, { kind, nullable }]) => {
        const raw = row[column];
        if (raw === null && nullable === true) return [column, null];
        const value = valueOf(raw, kind);
        if (value === undefined) throw new Error(`${FILES[name]}: row ${index} has no ${kind} in ${column}`);
        return [column, value];
      }),
    ),
  );
};

export const readRows = async (files: Files): Promise<Rows> => ({
  acts: (await rowsOf("acts", await files.read("acts"))) as unknown as readonly ActRow[],
  consolidations: (await rowsOf("consolidations", await files.read("consolidations"))) as unknown as readonly ConsolidationRow[],
  articles: (await rowsOf("articles", await files.read("articles"))) as unknown as readonly ArticleRow[],
});

const fetched = async (url: string): Promise<Response> => {
  const response = await fetch(url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  return response;
};

/** The dataset at the commit its `main` is at now. */
export const hubFiles = async (): Promise<Files> => {
  const { sha } = (await (await fetched(`${HUB}/api/datasets/${DATASET}/revision/main`)).json()) as { readonly sha?: unknown };
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) throw new Error("the Hub did not say which commit main is at");
  return {
    revision: sha,
    read: async (name) => {
      const bytes = new Uint8Array(await (await fetched(`${HUB}/datasets/${DATASET}/resolve/${sha}/${FILES[name]}`)).arrayBuffer());
      if (bytes.length > MAX_FILE_BYTES) throw new Error(`${FILES[name]} is ${bytes.length} bytes, more than this builder was written for`);
      return bytes;
    },
  };
};

/** The three files from a folder, by their own names: for a build of files that are not published. The revision is a hash of them. */
export const localFiles = (dir: string): Files => {
  const bytes = new Map(Object.entries(FILES).map(([name, path]) => [name, new Uint8Array(readFileSync(join(dir, path.slice(path.indexOf("/") + 1))))]));
  const hash = createHash("sha256");
  for (const part of bytes.values()) hash.update(part);
  return {
    revision: `local-${hash.digest("hex").slice(0, 16)}`,
    read: async (name) => bytes.get(name) ?? Promise.reject(new Error(`no ${name}`)),
  };
};
