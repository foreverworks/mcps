import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { liveFetch, writeFileAtomic } from "@foreverworks/mcp-kit";
import { parquetReadObjects } from "hyparquet";

import type { Clock, ProceduresPort, ProceduresSnapshot } from "../app/ports.js";
import { asAppError, type AppError, fail } from "../domain/errors.js";
import { type Procedure, procedureFromRow } from "../domain/procedures.js";

/**
 * The `onrc` config of the published dataset, kept on disk and in memory by
 * the Hub's revision of its `main` branch.
 *
 * A call answers from memory. Once an hour at most, the first call after
 * that asks the Hub which commit `main` is at; an unchanged commit costs that
 * one small request, a new one downloads `onrc/requirements.parquet` at that
 * exact commit (so a file and its revision can never disagree) and keeps it
 * as `requirements-<revision>.parquet`. A file is read in full before it
 * replaces the copy in use, so a damaged download never displaces a good one.
 * When the Hub cannot be asked, the copy in use keeps answering and the answer
 * says its check failed and how old that copy is.
 *
 * No credential: the dataset is public.
 */

export const DEFAULT_DATASET = "foreverworks/surse-oficiale-ro";
export const DEFAULT_HUB = "https://huggingface.co";
/** The one place in the dataset this server reads. */
export const FILE_PATH = "onrc/requirements.parquet";
/** Between two looks for a newer revision, a failed look included. */
export const CHECK_EVERY_SECONDS = 3600;

const META = "procedures.json";
const FILE_PREFIX = "requirements-";
const FILE_SUFFIX = ".parquet";
const SHA = /^[0-9a-f]{40}$/;

export type DatasetOptions = {
  /** `owner/name` on the Hub. */
  readonly dataset: string;
  /** The Hub's origin, without a trailing slash. */
  readonly hub: string;
  /** Where the downloaded copy is kept. */
  readonly stateDir: string;
  readonly now: Clock;
  readonly fetch?: typeof fetch;
  readonly userAgent?: string;
};

type Meta = { readonly dataset: string; readonly revision: string; readonly fetchedAt: number; readonly checkedAt: number };

const fileName = (revision: string): string => `${FILE_PREFIX}${revision}${FILE_SUFFIX}`;

const describe = (thrown: unknown): string => asAppError(thrown)?.message ?? (thrown instanceof Error ? thrown.message : String(thrown));

const unavailable = (message: string): AppError => ({ kind: "procedures_unavailable", message });

/** The Parquet file's rows as procedures. A file that is not Parquet, or whose rows are not the contract's, is `drift`. */
export const readProcedures = async (bytes: Uint8Array): Promise<readonly Procedure[]> => {
  let rows: Record<string, unknown>[];
  try {
    const file = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    rows = await parquetReadObjects({ file });
  } catch (thrown) {
    return fail({ kind: "drift", message: `${FILE_PATH} could not be read as Parquet (${describe(thrown)}); it may use a compression this server does not read, snappy being the one it does` });
  }
  return rows.map(procedureFromRow);
};

export const makeProcedures = (options: DatasetOptions): ProceduresPort => {
  const fetcher = options.fetch ?? liveFetch;
  const headers: Record<string, string> = { "user-agent": options.userAgent ?? "foreverworks-mcps/onrc" };
  const metaFile = join(options.stateDir, META);
  let settled: ProceduresSnapshot | undefined;
  let inflight: Promise<ProceduresSnapshot> | undefined;
  let nextCheck = 0;

  const get = async (url: string): Promise<Response> => {
    const response = await fetcher(url, { headers, signal: AbortSignal.timeout(60_000) }).catch((thrown: unknown) => fail(unavailable(`${url} could not be reached: ${describe(thrown)}`)));
    if (!response.ok) fail(unavailable(`${url} answered HTTP ${response.status}`));
    return response;
  };

  /** The commit `main` is at. */
  const latestRevision = async (): Promise<string> => {
    const url = `${options.hub}/api/datasets/${options.dataset}/revision/main`;
    const body = (await (await get(url)).json().catch(() => undefined)) as { sha?: unknown } | undefined;
    const sha = body?.sha;
    if (typeof sha !== "string" || !SHA.test(sha)) return fail({ kind: "drift", message: `the Hub's answer for ${options.dataset} has no commit "sha"` });
    return sha;
  };

  const readMeta = async (): Promise<Meta | undefined> => {
    try {
      const meta = JSON.parse(await readFile(metaFile, "utf8")) as Partial<Meta>;
      return meta.dataset === options.dataset && typeof meta.revision === "string" && SHA.test(meta.revision) && typeof meta.fetchedAt === "number" && typeof meta.checkedAt === "number" ? (meta as Meta) : undefined;
    } catch {
      return undefined;
    }
  };

  const keep = async (meta: Meta, bytes: Uint8Array | undefined): Promise<void> => {
    if (bytes !== undefined) await writeFileAtomic(options.stateDir, fileName(meta.revision), bytes);
    await writeFileAtomic(options.stateDir, META, `${JSON.stringify(meta)}\n`);
    // Only the revision in use is kept: the others were replaced by it.
    for (const name of await readdir(options.stateDir).catch(() => [])) {
      if (name.startsWith(FILE_PREFIX) && name.endsWith(FILE_SUFFIX) && name !== fileName(meta.revision)) await rm(join(options.stateDir, name), { force: true });
    }
  };

  const fromDisk = async (meta: Meta): Promise<ProceduresSnapshot> => ({
    dataset: options.dataset,
    revision: meta.revision,
    procedures: await readProcedures(await readFile(join(options.stateDir, fileName(meta.revision)))),
    fetchedAt: meta.fetchedAt,
    checkedAt: meta.checkedAt,
  });

  const refresh = async (): Promise<ProceduresSnapshot> => {
    const meta = await readMeta();
    // A copy on disk checked within the hour is the answer, with no request at all.
    if (settled === undefined && meta !== undefined && options.now() - meta.checkedAt < CHECK_EVERY_SECONDS) {
      const loaded = await fromDisk(meta).catch(() => undefined);
      if (loaded !== undefined) return loaded;
    }
    try {
      const revision = await latestRevision();
      const checkedAt = options.now();
      if (settled?.revision === revision) {
        await keep({ dataset: options.dataset, revision, fetchedAt: settled.fetchedAt, checkedAt }, undefined).catch(() => undefined);
        const { stale: _earlier, ...current } = settled;
        return { ...current, checkedAt };
      }
      if (meta?.revision === revision) {
        const onDisk = await fromDisk({ ...meta, checkedAt }).catch(() => undefined);
        if (onDisk !== undefined) {
          await keep({ dataset: options.dataset, revision, fetchedAt: meta.fetchedAt, checkedAt }, undefined).catch(() => undefined);
          return onDisk;
        }
      }
      const bytes = new Uint8Array(await (await get(`${options.hub}/datasets/${options.dataset}/resolve/${revision}/${FILE_PATH}`)).arrayBuffer());
      // Read in full before it replaces anything.
      const procedures = await readProcedures(bytes);
      const fetchedAt = options.now();
      await keep({ dataset: options.dataset, revision, fetchedAt, checkedAt }, bytes).catch(() => undefined);
      return { dataset: options.dataset, revision, procedures, fetchedAt, checkedAt };
    } catch (thrown) {
      const why = describe(thrown);
      if (settled !== undefined) return { ...settled, stale: `the last check for a newer revision failed (${why}); answering from revision ${settled.revision.slice(0, 7)}` };
      if (meta !== undefined) {
        const onDisk = await fromDisk(meta).catch(() => undefined);
        if (onDisk !== undefined) return { ...onDisk, stale: `the check for a newer revision failed (${why}); answering from the copy on disk, revision ${onDisk.revision.slice(0, 7)}` };
      }
      throw thrown;
    }
  };

  return {
    load: () => {
      if (settled !== undefined && options.now() < nextCheck) return Promise.resolve(settled);
      if (inflight !== undefined) return inflight;
      const attempt = refresh().then(
        (loaded) => {
          settled = loaded;
          // A failed look counts as a look: the next one is an hour after it.
          nextCheck = (loaded.stale === undefined ? loaded.checkedAt : options.now()) + CHECK_EVERY_SECONDS;
          inflight = undefined;
          return loaded;
        },
        (thrown: unknown) => {
          inflight = undefined;
          throw thrown;
        },
      );
      inflight = attempt;
      return attempt;
    },
  };
};
