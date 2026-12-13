import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { liveFetch, writeFileAtomic } from "@foreverworks/mcp-kit";
import { parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";

import type { Clock, ProceduresPort, ProceduresSnapshot } from "../app/ports.js";
import { asAppError, type AppError, fail } from "../domain/errors.js";
import { currentOf, type Procedure, procedureFromRow } from "../domain/procedures.js";

/**
 * The `onrc` config of the published dataset, kept on disk and in memory by
 * the Hub's revision of its `main` branch.
 *
 * A call answers from the copy it holds, at once: from memory, or from the
 * disk after a restart. Once an hour at most, the first call after that
 * starts a check in the background, which asks the Hub which commit `main`
 * is at; an unchanged commit costs that one small request, a new one
 * downloads `onrc/requirements.parquet` at that exact commit (so a file and
 * its revision can never disagree) and keeps it as
 * `requirements-<revision>.parquet`. A file is read in full before it
 * replaces the copy in use, so a damaged download, an empty file or one over
 * 20 MB never displaces a good one. When the Hub cannot be asked, the copy in
 * use keeps answering and the answer says its check failed and how old that
 * copy is. Only a first read with no copy at all waits for the Hub, and its
 * failure is remembered for a few minutes so that each call does not wait
 * again.
 *
 * No credential: the dataset is public.
 */

export const DEFAULT_DATASET = "foreverworks/surse-oficiale-ro";
export const DEFAULT_HUB = "https://huggingface.co";
/** The one place in the dataset this server reads. */
export const FILE_PATH = "onrc/requirements.parquet";
/** Between two looks for a newer revision, a failed look included. */
export const CHECK_EVERY_SECONDS = 3600;
/** How long a first read that failed is remembered, so the next calls fail at once instead of waiting for the Hub again. */
export const REMEMBER_FAILURE_SECONDS = 300;
/** A request to the Hub that has not started answering by then is given up. */
export const START_TIMEOUT_MS = 10_000;
/** Once it has started, the body has this long to arrive. */
const BODY_TIMEOUT_MS = 60_000;
/** The file is a few hundred kilobytes; one over this is not the file this server was written for. */
export const MAX_BYTES = 20 * 1024 * 1024;

const META = "procedures.json";
const FILE_PREFIX = "requirements-";
const FILE_SUFFIX = ".parquet";
const SHA = /^[0-9a-f]{40}$/;

/** The columns the tools answer with; the file's others (the page's whole text, its hash) are never read. */
const COLUMNS = ["entity", "operation", "title", "source_url", "read_from", "observed_at", "replaced_at", "documents", "fees", "legal_basis", "notes"];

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

/** The Parquet file's rows as procedures. A file that is not Parquet, whose rows are not the contract's, or that holds no current row is `drift`. */
export const readProcedures = async (bytes: Uint8Array): Promise<readonly Procedure[]> => {
  let rows: Record<string, unknown>[];
  try {
    const file = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    rows = await parquetReadObjects({ file, compressors, columns: COLUMNS });
  } catch (thrown) {
    return fail({ kind: "drift", message: `${FILE_PATH} could not be read as Parquet (${describe(thrown)})` });
  }
  const procedures = rows.map(procedureFromRow);
  if (currentOf(procedures).length === 0) return fail({ kind: "drift", message: `${FILE_PATH} holds no current operation (${procedures.length} rows, all replaced); the copy in use is kept` });
  return procedures;
};

/** A promise raced against a clock: past `ms` the request is aborted and this fails with `message`. */
const within = async <T>(ms: number, controller: AbortController, pending: Promise<T>, message: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(message));
    }, ms);
  });
  pending.catch(() => undefined);
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

const tooBig = (): never => fail({ kind: "drift", message: `${FILE_PATH} is larger than ${MAX_BYTES / 1024 / 1024} MB; it was not downloaded in full` });

/** The body, refused as soon as it is over the cap, whatever Content-Length said. */
const readCapped = async (response: Response): Promise<Uint8Array> => {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BYTES) return tooBig();
  const reader = response.body?.getReader();
  if (reader === undefined) {
    const whole = new Uint8Array(await response.arrayBuffer());
    return whole.length > MAX_BYTES ? tooBig() : whole;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return tooBig();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
};

export type Procedures = ProceduresPort & {
  /** Resolves when no background check is running. For tests and for a caller that wants the check done. */
  readonly idle: () => Promise<void>;
};

export const makeProcedures = (options: DatasetOptions): Procedures => {
  const fetcher = options.fetch ?? liveFetch;
  const headers: Record<string, string> = { "user-agent": options.userAgent ?? "foreverworks-mcps/onrc" };
  const metaFile = join(options.stateDir, META);
  let settled: ProceduresSnapshot | undefined;
  /** The check running in the background, if any. It never rejects. */
  let checking: Promise<void> | undefined;
  /** The first read with no copy, shared by every call that arrives while it waits. */
  let firstRead: Promise<ProceduresSnapshot> | undefined;
  let failedFirst: { readonly error: unknown; readonly until: number } | undefined;
  let nextCheck = 0;

  /** One GET: given up when it has not started answering in time, its body read by `read`. */
  const request = async <T>(url: string, read: (response: Response) => Promise<T>): Promise<T> => {
    const controller = new AbortController();
    try {
      const response = await within(START_TIMEOUT_MS, controller, fetcher(url, { headers, signal: controller.signal }), `no answer within ${START_TIMEOUT_MS / 1000} seconds`);
      if (!response.ok) return fail(unavailable(`${url} answered HTTP ${response.status}`));
      return await within(BODY_TIMEOUT_MS, controller, read(response), `the answer did not arrive within ${BODY_TIMEOUT_MS / 1000} seconds`);
    } catch (thrown) {
      if (asAppError(thrown) !== undefined) throw thrown;
      return fail(unavailable(`${url} could not be reached: ${describe(thrown)}`));
    }
  };

  /** The commit `main` is at. */
  const latestRevision = async (): Promise<string> => {
    const body = (await request(`${options.hub}/api/datasets/${options.dataset}/revision/main`, (r) => r.json().catch(() => undefined))) as { sha?: unknown } | undefined;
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

  /** The copy on disk, if there is a readable one. */
  const fromDisk = async (): Promise<ProceduresSnapshot | undefined> => {
    const meta = await readMeta();
    if (meta === undefined) return undefined;
    try {
      return { dataset: options.dataset, revision: meta.revision, procedures: await readProcedures(await readFile(join(options.stateDir, fileName(meta.revision)))), fetchedAt: meta.fetchedAt, checkedAt: meta.checkedAt };
    } catch {
      return undefined;
    }
  };

  /** Ask the Hub: the copy in use again with a fresh check time, or the newer revision. Fails with the reason when the Hub cannot say or its file is not good. */
  const lookForNewer = async (current: ProceduresSnapshot | undefined): Promise<ProceduresSnapshot> => {
    const revision = await latestRevision();
    const checkedAt = options.now();
    if (current?.revision === revision) {
      await keep({ dataset: options.dataset, revision, fetchedAt: current.fetchedAt, checkedAt }, undefined).catch(() => undefined);
      const { stale: _earlier, ...unchanged } = current;
      return { ...unchanged, checkedAt };
    }
    const bytes = await request(`${options.hub}/datasets/${options.dataset}/resolve/${revision}/${FILE_PATH}`, readCapped);
    // Read in full before it replaces anything.
    const procedures = await readProcedures(bytes);
    const fetchedAt = options.now();
    await keep({ dataset: options.dataset, revision, fetchedAt, checkedAt }, bytes).catch(() => undefined);
    return { dataset: options.dataset, revision, procedures, fetchedAt, checkedAt };
  };

  const check = (): void => {
    if (checking !== undefined) return;
    const held = settled;
    checking = lookForNewer(held)
      .then(
        (next) => {
          settled = next;
        },
        (thrown: unknown) => {
          if (held !== undefined) settled = { ...held, stale: `the last check for a newer revision failed (${describe(thrown)}); answering from revision ${held.revision.slice(0, 7)}` };
        },
      )
      .then(() => {
        // A failed look counts as a look: the next one is an hour after it.
        nextCheck = options.now() + CHECK_EVERY_SECONDS;
        checking = undefined;
      });
  };

  const readFirst = async (): Promise<ProceduresSnapshot> => {
    const disk = await fromDisk();
    if (disk !== undefined) {
      settled = disk;
      nextCheck = disk.checkedAt + CHECK_EVERY_SECONDS;
      if (options.now() >= nextCheck) check();
      return disk;
    }
    try {
      const loaded = await lookForNewer(undefined);
      settled = loaded;
      nextCheck = loaded.checkedAt + CHECK_EVERY_SECONDS;
      return loaded;
    } catch (thrown) {
      failedFirst = { error: thrown, until: options.now() + REMEMBER_FAILURE_SECONDS };
      throw thrown;
    }
  };

  return {
    load: async () => {
      if (settled !== undefined) {
        if (options.now() >= nextCheck) check();
        return settled;
      }
      if (failedFirst !== undefined && options.now() < failedFirst.until) throw failedFirst.error;
      firstRead ??= readFirst().finally(() => {
        firstRead = undefined;
      });
      return firstRead;
    },
    idle: async () => {
      await checking;
    },
  };
};
