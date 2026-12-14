import { describeFailure, fail, inputError } from "../../domain/errors.js";
import { planBatch, planReconcile, type FeedEvent, type ListedNote, type Work } from "../../domain/follow.js";
import type { Deps, Follower, FollowStatus } from "../ports.js";
import { createCollection } from "../usecases/collections.js";
import { indexDocument, targetFor, type Target } from "../usecases/indexing.js";
import type { FollowConfig, FollowSpec } from "./config.js";
import type { NotesFeed } from "./feed.js";
import { makeKeyedLock, makeWindow, mapLimit, REAL_TIMERS, type Timers, type Window } from "./keyed.js";

export type FollowerOptions = {
  /** What the server runs on, without a follower of its own. */
  readonly deps: Deps;
  readonly config: FollowConfig;
  readonly feed: NotesFeed;
  /** One structured line each. Default: JSON on stderr, as the server's other log lines. */
  readonly log?: (line: Readonly<Record<string, unknown>>) => void;
  /** How long changes are gathered before they are handled together. Default 500 ms. */
  readonly windowMs?: number;
  /** The wait before a dropped connection is opened again, from the first to the longest. Default 1 s to 30 s. */
  readonly retryMinMs?: number;
  readonly retryMaxMs?: number;
  /** The wait before a full comparison repairs what a batch could not index, doubling to 10 minutes. Default 30 s. */
  readonly repairMs?: number;
  /** Notes handled at once. Default 4. */
  readonly concurrency?: number;
  readonly timers?: Timers;
};

/** How many times a note that failed to index is tried again within its batch, before the comparison that repairs it. */
const ATTEMPTS = 3;
const MAX_REPAIR_MS = 10 * 60_000;
/** A listing this many pages long is not a listing of notes: it is a server that does not move its cursor. */
const MAX_PAGES = 10_000;
const STORED_PAGE = 1000;
/** How long a stop waits for work in hand. */
const STOP_WAIT_MS = 15_000;

type Done = { readonly status: "indexed" | "unchanged" | "removed" | "absent" | "skipped" | "failed"; readonly source: string; readonly error?: string };

type FollowState = {
  lastIndexed?: { source: string; at: string; lag_ms: number };
  lastReconcile?: NonNullable<FollowStatus["follows"][number]["last_reconcile"]>;
  lastError?: string;
};

type LayerState = {
  readonly layer: string;
  /** Indexes into the config's follows. */
  readonly follows: readonly number[];
  readonly window: Window<FeedEvent>;
  connected: boolean;
  cursor: number | undefined;
  lastEventAt: string | undefined;
  lastError: string | undefined;
  /** False while there is no cursor to resume from: no cursor is kept until a full comparison has finished, so a restart before it repeats it. */
  armed: boolean;
  /** Where the feed stood when the connection without a cursor was made. */
  head: number | undefined;
  /** The newest change handled while not armed. */
  pending: number;
  repairs: number;
  repairTimer: unknown;
  running: Promise<boolean> | undefined;
  handling: Promise<void>;
  loop: Promise<void> | undefined;
};

const stderrLog = (line: Readonly<Record<string, unknown>>): void => {
  process.stderr.write(`${JSON.stringify(line)}\n`);
};

const sleepFor = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

const tally = (done: readonly Done[]) => ({
  indexed: done.filter((d) => d.status === "indexed").length,
  unchanged: done.filter((d) => d.status === "unchanged").length,
  removed: done.filter((d) => d.status === "removed").length,
  failed: done.filter((d) => d.status === "failed").length,
});

/**
 * Keeps collections in step with a notes server. One stream of its change feed per layer; changes are gathered
 * for a moment, deduplicated by note, and each note is read from the server and indexed (or its document
 * removed when it is archived or gone). A cursor in the database says where to resume, and moves only past
 * changes that were handled. A full comparison of each follow with the server, on every connection and every
 * `reconcile_minutes`, finds whatever the stream did not carry: a change made while this server was down and
 * the feed no longer holds, a note the embedding provider refused when it was changed.
 */
export const makeFollower = (options: FollowerOptions): Follower => {
  const { deps, config, feed } = options;
  const log = options.log ?? stderrLog;
  const windowMs = options.windowMs ?? 500;
  const retryMin = options.retryMinMs ?? 1000;
  const retryMax = options.retryMaxMs ?? 30_000;
  const repairMs = options.repairMs ?? 30_000;
  const concurrency = options.concurrency ?? 4;
  const timers = options.timers ?? REAL_TIMERS;
  const follows = config.follows;
  const locks = makeKeyedLock();
  const stopping = new AbortController();
  const states = follows.map((): FollowState => ({}));
  let periodic: unknown;
  let started = false;

  const layerOf = (layer: string): LayerState => layers.find((l) => l.layer === layer) as LayerState;
  const layers: LayerState[] = [...new Set(follows.map((f) => f.layer))].map((layer) => {
    const state: LayerState = {
      layer,
      follows: follows.flatMap((f, i) => (f.layer === layer ? [i] : [])),
      window: makeWindow<FeedEvent>(windowMs, (events) => {
        state.handling = state.handling.then(() => handleBatch(state, events)).catch(() => undefined);
      }, timers),
      connected: false,
      cursor: undefined,
      lastEventAt: undefined,
      lastError: undefined,
      armed: false,
      head: undefined,
      pending: 0,
      repairs: 0,
      repairTimer: undefined,
      running: undefined,
      handling: Promise.resolve(),
      loop: undefined,
    };
    return state;
  });

  // The collection a follow writes to, made when it is missing; found once for a run of work.
  const targetsForRun = (): ((follow: FollowSpec) => Promise<Target>) => {
    const cache = new Map<string, Promise<Target>>();
    return (follow) => {
      let found = cache.get(follow.collection);
      if (found === undefined) {
        found = ensureTarget(follow);
        cache.set(follow.collection, found);
      }
      return found;
    };
  };
  const ensureTarget = async (follow: FollowSpec): Promise<Target> => {
    await locks.run(`collection\u0000${follow.collection}`, async () => {
      if ((await deps.store.collectionInfos()).some((c) => c.name === follow.collection)) return;
      await createCollection(deps, { name: follow.collection, description: follow.description, provider: follow.embeddingProvider, embeddingModel: undefined });
    });
    return targetFor(deps, follow.collection);
  };

  const removeFromCollection = async (follow: FollowSpec, source: string): Promise<number> => {
    const collection = (await deps.store.collectionInfos()).find((c) => c.name === follow.collection);
    if (collection === undefined) return 0;
    if (collection.snapshot) return fail(inputError(`collection "${collection.name}" is a snapshot, which is frozen`));
    return deps.store.removeDocuments(follow.collection, [source]);
  };

  /** Brings one document in step with the note: read as it is now, indexed unless it is unchanged, removed when it is archived or gone. */
  const syncNote = (follow: FollowSpec, path: string, source: string, targets: (follow: FollowSpec) => Promise<Target>): Promise<Done> =>
    locks.run(`${follow.collection}\u0000${source}`, async (): Promise<Done> => {
      try {
        const note = await feed.get(follow.layer, path);
        if (!note.found || note.archived) return { status: (await removeFromCollection(follow, source)) > 0 ? "removed" : "absent", source };
        const outcome = await indexDocument(deps, await targets(follow), { source, bytes: Buffer.from(note.content, "utf8") });
        return outcome.status === "failed" ? { status: "failed", source, error: outcome.error } : { status: outcome.status, source };
      } catch (thrown) {
        return { status: "failed", source, error: describeFailure(thrown) };
      }
    });

  const saveCursor = async (state: LayerState, seq: number): Promise<void> => {
    try {
      await deps.store.saveFollowCursor(config.url, state.layer, seq);
      state.cursor = Math.max(state.cursor ?? 0, seq);
    } catch (thrown) {
      state.lastError = `the cursor could not be saved: ${describeFailure(thrown)}`;
    }
  };

  const advance = async (state: LayerState, seq: number | undefined): Promise<void> => {
    if (seq === undefined) return;
    if (!state.armed) state.pending = Math.max(state.pending, seq);
    else await saveCursor(state, seq);
  };

  const scheduleRepair = (state: LayerState): void => {
    if (stopping.signal.aborted || state.repairTimer !== undefined) return;
    const delay = Math.min(repairMs * 2 ** state.repairs, MAX_REPAIR_MS);
    state.repairs += 1;
    state.repairTimer = timers.set(() => {
      state.repairTimer = undefined;
      void reconcileLayer(state);
    }, delay);
  };

  const handleBatch = async (state: LayerState, events: readonly FeedEvent[]): Promise<void> => {
    const started = Date.now();
    try {
      const planned = planBatch(follows, events);
      const targets = targetsForRun();
      const run = (work: readonly Work[]) => mapLimit(work, concurrency, (w) => syncNote(follows[w.follow] as FollowSpec, w.path, w.source, targets));
      let done = await run(planned.work);
      // A provider that is down for a moment should not cost the change: tried again here, and by the next comparison in any case.
      for (let attempt = 1; attempt < ATTEMPTS && !stopping.signal.aborted; attempt += 1) {
        const again = planned.work.filter((_, i) => done[i]?.status === "failed");
        if (again.length === 0) break;
        await sleepFor(retryMin * 2 ** (attempt - 1), stopping.signal);
        const retried = await run(again);
        let next = 0;
        done = done.map((d) => (d.status === "failed" ? (retried[next++] as Done) : d));
      }
      const at = deps.now();
      const lags: number[] = [];
      planned.work.forEach((w, i) => {
        const d = done[i] as Done;
        const st = states[w.follow] as FollowState;
        if (d.status === "failed") st.lastError = `${d.source}: ${d.error ?? "failed"}`;
        if (d.status !== "indexed") return;
        const ms = Math.max(0, at.getTime() - Date.parse(w.at));
        st.lastIndexed = { source: d.source, at: at.toISOString(), lag_ms: ms };
        lags.push(ms);
      });
      for (const i of state.follows) if (!planned.work.some((w, k) => w.follow === i && done[k]?.status === "failed")) delete (states[i] as FollowState).lastError;
      const counts = tally(done);
      log({
        event: "follow_batch",
        layer: state.layer,
        events: events.length,
        notes: planned.work.length,
        ignored: planned.ignored,
        merged: planned.merged,
        ...counts,
        ...(lags.length === 0 ? {} : { lag_ms_max: Math.max(...lags) }),
        ms: Date.now() - started,
        ...(counts.failed > 0 ? { failures: done.filter((d) => d.status === "failed").slice(0, 5).map((d) => `${d.source}: ${d.error ?? ""}`) } : {}),
      });
      // Failed notes are not lost with the cursor: the comparison that follows indexes them, and so does the next start.
      if (counts.failed > 0) scheduleRepair(state);
      await advance(state, planned.last);
    } catch (thrown) {
      // Nothing is advanced: the changes are read again by the next connection or comparison.
      state.lastError = describeFailure(thrown);
      log({ event: "follow_batch_failed", layer: state.layer, error: state.lastError });
      scheduleRepair(state);
    }
  };

  const listAll = async (follow: FollowSpec): Promise<{ readonly notes: readonly ListedNote[]; readonly complete: boolean }> => {
    const notes = new Map<string, ListedNote>();
    let since = 0;
    for (let page = 0; ; page += 1) {
      const got = await feed.list(follow.layer, { prefix: follow.prefix, since });
      for (const note of got.items) notes.set(note.path, note);
      if (!got.hasMore) return { notes: [...notes.values()], complete: true };
      // A page that does not move the cursor would repeat for ever.
      if (got.nextCursor <= since || page >= MAX_PAGES) return { notes: [...notes.values()], complete: false };
      since = got.nextCursor;
    }
  };

  const storedUnder = async (follow: FollowSpec): Promise<readonly { source: string; sha256: string }[]> => {
    if (!(await deps.store.collectionInfos()).some((c) => c.name === follow.collection)) return [];
    const out: { source: string; sha256: string }[] = [];
    for (let offset = 0; ; offset += STORED_PAGE) {
      const page = await deps.store.documents(follow.collection, { prefix: `${follow.sourceRoot}/`, limit: STORED_PAGE, offset });
      out.push(...page.rows.map((r) => ({ source: r.source, sha256: r.sha256 })));
      if (offset + page.rows.length >= page.total || page.rows.length === 0) return out;
    }
  };

  /** One full comparison of a follow with the server. True when it ran to the end without a failure. */
  const reconcileFollow = async (index: number, targets: (follow: FollowSpec) => Promise<Target>): Promise<boolean> => {
    const follow = follows[index] as FollowSpec;
    const st = states[index] as FollowState;
    const started = Date.now();
    const finish = (result: NonNullable<FollowState["lastReconcile"]>): boolean => {
      st.lastReconcile = result;
      if (result.error === undefined && result.failed === 0) delete st.lastError;
      else st.lastError = result.error ?? `${result.failed} notes could not be indexed`;
      log({ event: "follow_reconcile", layer: follow.layer, collection: follow.collection, ...result, ms: Date.now() - started });
      return result.error === undefined && result.failed === 0;
    };
    const at = deps.now().toISOString();
    try {
      const listing = await listAll(follow);
      await targets(follow);
      const plan = planReconcile(follow, listing.notes, await storedUnder(follow), listing.complete);
      const synced = await mapLimit(plan.index, concurrency, (item) => syncNote(follow, item.path, item.source, targets));
      // A note made after the listing was read is not an orphan: each candidate is asked after again, under its lock, before it goes.
      const pruned = await mapLimit(
        plan.prune,
        concurrency,
        (item): Promise<Done> =>
          locks.run(`${follow.collection}\u0000${item.source}`, async (): Promise<Done> => {
            try {
              const note = await feed.get(follow.layer, item.path);
              if (note.found && !note.archived) return { status: "unchanged", source: item.source };
              return { status: (await removeFromCollection(follow, item.source)) > 0 ? "removed" : "absent", source: item.source };
            } catch (thrown) {
              return { status: "failed", source: item.source, error: describeFailure(thrown) };
            }
          }),
      );
      const counts = tally([...synced, ...pruned]);
      return finish({
        at,
        notes: plan.index.length + plan.unchanged,
        indexed: counts.indexed,
        unchanged: plan.unchanged + counts.unchanged,
        removed: counts.removed,
        failed: counts.failed,
        ...(plan.refused === undefined ? {} : { refused_removal: plan.refused }),
      });
    } catch (thrown) {
      return finish({ at, notes: 0, indexed: 0, unchanged: 0, removed: 0, failed: 0, error: describeFailure(thrown) });
    }
  };

  const onReconciled = async (state: LayerState): Promise<void> => {
    state.repairs = 0;
    if (state.armed || state.head === undefined) return;
    state.armed = true;
    await saveCursor(state, Math.max(state.head, state.pending));
  };

  /** A full comparison of every follow of a layer; one at a time, and a call while one runs is answered by it. */
  const reconcileLayer = (state: LayerState): Promise<boolean> => {
    state.running ??= (async () => {
      try {
        const targets = targetsForRun();
        let ok = true;
        for (const index of state.follows) ok = (await reconcileFollow(index, targets)) && ok;
        if (ok) await onReconciled(state);
        else scheduleRepair(state);
        return ok;
      } finally {
        state.running = undefined;
      }
    })();
    return state.running;
  };

  const runLayer = async (state: LayerState): Promise<void> => {
    const signal = stopping.signal;
    let delay = retryMin;
    const failed = async (what: string, thrown: unknown): Promise<void> => {
      state.connected = false;
      state.lastError = `${what}: ${describeFailure(thrown)}`;
      log({ event: "follow_disconnected", layer: state.layer, error: state.lastError, retry_ms: delay });
      await sleepFor(delay, signal);
      delay = Math.min(delay * 2, retryMax);
    };
    while (!signal.aborted) {
      let since: number | undefined;
      try {
        since = await deps.store.followCursor(config.url, state.layer);
      } catch (thrown) {
        await failed("the cursor could not be read", thrown);
        continue;
      }
      state.cursor = since;
      state.armed = since !== undefined;
      state.head = undefined;
      state.pending = 0;
      let opened;
      try {
        opened = await feed.open(state.layer, since, signal);
      } catch (thrown) {
        if (signal.aborted) break;
        await failed("the notes server cannot be reached", thrown);
        continue;
      }
      if (opened.gone) {
        // What the server kept no longer reaches back to the cursor: start again from where it is now, after a comparison covers the gap.
        log({ event: "follow_cursor_gone", layer: state.layer, cursor: since });
        await deps.store.clearFollowCursor(config.url, state.layer).catch(() => undefined);
        state.cursor = undefined;
        continue;
      }
      delay = retryMin;
      state.connected = true;
      state.lastError = undefined;
      try {
        for await (const message of opened.messages) {
          if (message.kind === "change") {
            if (message.event.layer !== state.layer) continue;
            state.lastEventAt = message.event.at;
            state.window.add(message.event);
          } else {
            if (!state.armed) state.head = message.cursor;
            // Everything the stream did not carry is found by comparing: on every connection, after the feed's position is known.
            void reconcileLayer(state);
          }
        }
      } catch (thrown) {
        if (!signal.aborted) {
          state.lastError = `the connection dropped: ${describeFailure(thrown)}`;
          log({ event: "follow_disconnected", layer: state.layer, error: state.lastError });
        }
      }
      state.connected = false;
      await sleepFor(retryMin, signal);
    }
    state.connected = false;
  };

  const everyReconcile = (): void => {
    periodic = timers.set(() => {
      for (const state of layers) void reconcileLayer(state);
      if (!stopping.signal.aborted) everyReconcile();
    }, config.reconcileMinutes * 60_000);
  };

  return {
    start: () => {
      if (started) return;
      started = true;
      log({ event: "follow_started", url: config.url, layers: layers.map((l) => l.layer), follows: follows.length });
      for (const state of layers) {
        state.loop = runLayer(state).catch((thrown: unknown) => log({ event: "follow_stopped_with_error", layer: state.layer, error: describeFailure(thrown) }));
      }
      everyReconcile();
    },
    stop: async () => {
      stopping.abort();
      if (periodic !== undefined) timers.clear(periodic);
      for (const state of layers) {
        state.window.stop();
        if (state.repairTimer !== undefined) timers.clear(state.repairTimer);
      }
      const settled = Promise.all(layers.flatMap((l) => [l.loop, l.handling, l.running])).then(() => undefined, () => undefined);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([settled, new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_WAIT_MS)))]);
      clearTimeout(timer);
    },
    status: () => ({
      url: config.url,
      reconcile_minutes: config.reconcileMinutes,
      follows: follows.map((f, i) => {
        const layer = layerOf(f.layer);
        const st = states[i] as FollowState;
        const error = st.lastError ?? layer.lastError;
        return {
          layer: f.layer,
          prefix: f.prefix,
          recursive: f.recursive,
          collection: f.collection,
          source_root: f.sourceRoot,
          connected: layer.connected,
          ...(layer.cursor === undefined ? {} : { cursor: layer.cursor }),
          ...(layer.lastEventAt === undefined ? {} : { last_event_at: layer.lastEventAt }),
          ...(st.lastIndexed === undefined ? {} : { last_indexed: st.lastIndexed }),
          ...(st.lastReconcile === undefined ? {} : { last_reconcile: st.lastReconcile }),
          ...(error === undefined ? {} : { last_error: error }),
        };
      }),
    }),
  };
};
