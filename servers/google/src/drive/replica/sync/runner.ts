/**
 * The sync runner: the replica's only writer.
 *
 * A cycle reads Drive's metadata first (the whole listing the first time, the
 * changes feed after), plans the manifest from it, publishes it, then fetches
 * the content that is missing, a few files at a time, publishing progress as
 * it goes. The cursor is taken BEFORE the first listing, so a change made while
 * the listing runs is read again from the feed rather than lost; applying a
 * change twice is harmless, because each one carries the item's whole state.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { asAppError } from "../../domain/errors.js";
import type { ReplicaConfig } from "../config.js";
import { countsOf, dayOf, FORMAT_VERSION, type Manifest, type ManifestEntry, manifestPath, type Status } from "../store.js";
import { ensureLayout, publishManifest, writeAtomicBeside, writeSnapshot, writeStatus } from "../writer.js";
import { isInvalidCursor, type Item, type ItemChange, type ReplicaDrive } from "./api.js";
import { runJob } from "./fetch.js";
import { collectGarbage } from "./gc.js";
import { type Job, knownFrom, plan } from "./plan.js";

/** What the sync remembers between cycles and restarts, in its state directory. */
export type SyncState = {
  readonly version: typeof FORMAT_VERSION;
  readonly cursor: string | null;
  readonly cursorAt: string | null;
  readonly rootId: string | null;
  /** Every item Drive listed, in My Drive or not: an item outside it now may be moved in later, with its subtree. */
  readonly items: readonly Item[];
  /** True once a cycle has ended with nothing pending: the first pull is over. */
  readonly settled: boolean;
  readonly syncedAt: string | null;
  /** The day garbage was last collected (UTC). */
  readonly gcDay: string | null;
  /**
   * The day (UTC) Drive's whole listing was last read. The changes feed can miss items (a folder
   * trashed and restored may not report every descendant again), so each new day lists everything:
   * content is matched by checksum, so what is held is not downloaded again.
   */
  readonly relistDay?: string | null;
};

const EMPTY: SyncState = { version: FORMAT_VERSION, cursor: null, cursorAt: null, rootId: null, items: [], settled: false, syncedAt: null, gcDay: null, relistDay: null };

const STATE_FILE = "state.json";

/**
 * The remembered state, or the empty one when there is none, it is of another format or it cannot be
 * parsed: the whole drive is then listed again, which is safe (content is matched by checksum).
 */
export const loadState = async (stateDir: string, log: (line: string) => void = () => undefined): Promise<SyncState> => {
  const text = await readFile(join(stateDir, STATE_FILE), "utf8").catch(() => undefined);
  if (text === undefined) return EMPTY;
  try {
    const parsed = JSON.parse(text) as SyncState;
    return parsed.version === FORMAT_VERSION && Array.isArray(parsed.items) ? parsed : EMPTY;
  } catch (thrown) {
    log(`${STATE_FILE} could not be read (${asAppError(thrown)?.message ?? String(thrown)}); listing everything again`);
    return EMPTY;
  }
};

const saveState = (stateDir: string, state: SyncState): Promise<void> => writeAtomicBeside(join(stateDir, STATE_FILE), JSON.stringify(state));

/** The published manifest, or undefined when there is none or it cannot be parsed: what it knew is then fetched again. */
const loadManifest = async (root: string, log: (line: string) => void): Promise<Manifest | undefined> => {
  const text = await readFile(manifestPath(root), "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as Manifest;
    return parsed.version === FORMAT_VERSION && Array.isArray(parsed.entries) ? parsed : undefined;
  } catch (thrown) {
    log(`the manifest could not be read (${asAppError(thrown)?.message ?? String(thrown)}); planning from Drive alone`);
    return undefined;
  }
};

export type SyncDeps = {
  readonly drive: ReplicaDrive;
  readonly config: ReplicaConfig;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
};

export type CycleOptions = {
  /** Stop starting new downloads after this long; what is left stays pending for the next cycle. Unbounded when absent. */
  readonly budgetMs?: number;
  readonly signal?: AbortSignal;
  /** How often progress is published while content arrives. */
  readonly publishEveryMs?: number;
};

export type CycleResult = {
  /** The metadata was read to its end and no fetch failed. */
  readonly ok: boolean;
  readonly status: Status;
  /** Files whose fetch failed this cycle, with why. */
  readonly failures: readonly string[];
  /** Fetches the cycle's budget left for the next one. */
  readonly left: number;
};

/** Back-off for a file that keeps failing, so one bad file is not fetched every minute. */
type Retry = { readonly failures: number; readonly nextAt: number; readonly reason: string };

const MAX_RETRY_MS = 3_600_000;

/** A sync for one replica: `cycle` runs one pass and may be called again, as `--watch` does. */
export const makeSync = (deps: SyncDeps) => {
  const { drive, config } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => undefined);
  const root = config.root;
  const retries = new Map<string, Retry>();
  let state: SyncState | undefined;
  let manifest: Manifest | undefined;
  let publishedHash: string | undefined;
  let snapshotDay: string | undefined;

  const listAll = async (): Promise<{ cursor: string; cursorAt: string; rootId: string; items: Item[]; relistDay: string }> => {
    const cursorAt = now().toISOString();
    const cursor = await drive.startPageToken();
    const rootId = await drive.rootId();
    const items: Item[] = [];
    let page: string | undefined;
    do {
      const got = await drive.listPage(page);
      for (const change of got.items) if (change.item) items.push(change.item);
      page = got.nextPageToken;
    } while (page !== undefined);
    log(`listed ${items.length} items`);
    return { cursor, cursorAt, rootId, items, relistDay: dayOf(now()) };
  };

  const apply = (items: Map<string, Item>, changes: readonly ItemChange[]): void => {
    for (const change of changes) {
      if (change.item === null) items.delete(change.id);
      else items.set(change.id, change.item);
    }
  };

  /** The metadata half of a cycle: Drive's current state of every item, and the cursor that follows it. */
  const readMetadata = async (held: SyncState): Promise<SyncState> => {
    if (held.cursor === null || held.rootId === null) {
      const listed = await listAll();
      return { ...held, ...listed };
    }
    if (held.relistDay !== dayOf(now())) {
      // Once a day, whatever the feed said: it can miss items, and a full listing puts them right.
      log("a new day: listing everything again");
      const listed = await listAll();
      return { ...held, ...listed };
    }
    const cursorAt = now().toISOString();
    const items = new Map(held.items.map((item) => [item.id, item]));
    let token = held.cursor;
    try {
      for (;;) {
        const page = await drive.changes(token);
        apply(items, page.changes);
        if (page.nextPageToken) token = page.nextPageToken;
        else {
          token = page.newStartPageToken ?? token;
          break;
        }
      }
    } catch (thrown) {
      if (!isInvalidCursor(thrown)) throw thrown;
      // Expired or unknown: everything is listed again. Content already in the store is matched by
      // checksum (or, for a Google file, by its modification time), so nothing is downloaded twice.
      log("the changes cursor was refused; listing everything again");
      const listed = await listAll();
      return { ...held, ...listed };
    }
    return { ...held, cursor: token, cursorAt, items: [...items.values()] };
  };

  const hashOf = (entries: readonly ManifestEntry[]): string => createHash("sha256").update(JSON.stringify(entries)).digest("hex");

  const publish = async (entries: readonly ManifestEntry[], held: SyncState): Promise<void> => {
    const hash = hashOf(entries);
    const day = dayOf(now());
    if (hash === publishedHash && manifest !== undefined) {
      // Unchanged, but a new day still gets its snapshot: as_of on a quiet day must find one.
      if (snapshotDay !== day) {
        await writeSnapshot(root, day, manifest);
        snapshotDay = day;
      }
      return;
    }
    const next: Manifest = { version: FORMAT_VERSION, generatedAt: now().toISOString(), cursorAt: held.cursorAt ?? now().toISOString(), rootId: held.rootId ?? "", entries };
    await publishManifest(root, next);
    await writeSnapshot(root, day, next);
    manifest = next;
    publishedHash = hash;
    snapshotDay = day;
  };

  const statusOf = (held: SyncState, entries: readonly ManifestEntry[], error?: string): Status => {
    const counts = countsOf(entries);
    return {
      version: FORMAT_VERSION,
      ok: error === undefined,
      phase: held.settled ? "steady" : "initial",
      syncedAt: held.syncedAt,
      cursorAt: held.cursorAt,
      lastCycleAt: now().toISOString(),
      ...(error === undefined ? {} : { error: { at: now().toISOString(), message: error } }),
      pending: counts.pending,
      counts,
      intervalSeconds: config.intervalSeconds,
    };
  };

  /** Runs jobs a few at a time; resolves when every started job has ended. */
  const runJobs = async (jobs: readonly Job[], entries: Map<string, ManifestEntry>, held: SyncState, options: CycleOptions): Promise<{ readonly failures: string[]; readonly left: number }> => {
    const failures: string[] = [];
    const deadline = options.budgetMs === undefined ? Infinity : Date.now() + options.budgetMs;
    const publishEvery = options.publishEveryMs ?? 30_000;
    let lastPublish = Date.now();
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < jobs.length && Date.now() < deadline && !options.signal?.aborted) {
        const job = jobs[next++] as Job;
        const outcome = await runJob(root, drive, job, options.signal);
        entries.set(outcome.entry.id, outcome.entry);
        if (outcome.retry) {
          const before = retries.get(job.entry.id);
          const failuresSoFar = (before?.failures ?? 0) + 1;
          retries.set(job.entry.id, { failures: failuresSoFar, nextAt: now().getTime() + Math.min(MAX_RETRY_MS, 30_000 * 2 ** (failuresSoFar - 1)), reason: outcome.entry.reason ?? "" });
          failures.push(outcome.error ?? job.entry.path);
          log(`failed: ${outcome.error ?? job.entry.path}`);
        } else retries.delete(job.entry.id);
        if (Date.now() - lastPublish >= publishEvery) {
          lastPublish = Date.now();
          const list = [...entries.values()];
          await publish(list, held);
          await writeStatus(root, statusOf(held, list));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, config.concurrency) }, worker));
    return { failures, left: jobs.length - next };
  };

  const cycle = async (options: CycleOptions = {}): Promise<CycleResult> => {
    await ensureLayout(root);
    state ??= await loadState(config.stateDir, log);
    manifest ??= await loadManifest(root, log);
    if (manifest && publishedHash === undefined) publishedHash = hashOf(manifest.entries);
    const previous = manifest?.entries ?? [];

    let held: SyncState;
    try {
      held = await readMetadata(state);
      held = { ...held, syncedAt: now().toISOString() };
      await saveState(config.stateDir, held);
      state = held;
    } catch (thrown) {
      const error = asAppError(thrown);
      const status = statusOf(state, previous, `reading Drive's changes failed: ${error?.message ?? String(thrown)}`);
      await writeStatus(root, status);
      log(status.error?.message ?? "");
      return { ok: false, status, failures: [], left: 0 };
    }

    const planned = plan(new Map(held.items.map((item) => [item.id, item])), { rootId: held.rootId ?? "", exclude: config.exclude, maxFileBytes: config.maxFileBytes }, knownFrom(previous));
    const entries = new Map(planned.entries.map((entry) => [entry.id, entry]));
    const due: Job[] = [];
    for (const job of planned.jobs) {
      const retry = retries.get(job.entry.id);
      if (retry && retry.nextAt > now().getTime()) entries.set(job.entry.id, { ...job.entry, reason: retry.reason || job.entry.reason || "" } as ManifestEntry);
      else due.push(job);
    }
    // Only files still in the plan keep a back-off.
    for (const id of retries.keys()) if (!entries.has(id)) retries.delete(id);

    await publish([...entries.values()], held);
    if (due.length > 0) log(`fetching ${due.length} files`);
    const { failures, left } = await runJobs(due, entries, held, options);

    const final = [...entries.values()];
    const counts = countsOf(final);
    if (!held.settled && counts.pending === 0) {
      held = { ...held, settled: true };
      await saveState(config.stateDir, held);
      state = held;
    }
    await publish(final, held);

    const today = dayOf(now());
    if (held.gcDay !== today) {
      const gc = await collectGarbage(root, final, { today: now(), keepDays: config.snapshotDays });
      log(`retention: ${gc.snapshotsRemoved} snapshots, ${gc.objectsRemoved} objects and ${gc.textsRemoved} texts removed`);
      if (gc.sweepSkipped) log("retention: a kept snapshot could not be read, so no object or text was removed");
      held = { ...held, gcDay: today };
      await saveState(config.stateDir, held);
      state = held;
    }

    const error = failures.length === 0 ? undefined : `${failures.length} file${failures.length === 1 ? "" : "s"} could not be fetched; the first: ${failures[0]}`;
    const status = statusOf(held, final, error);
    await writeStatus(root, status);
    return { ok: error === undefined, status, failures, left };
  };

  return { cycle };
};
