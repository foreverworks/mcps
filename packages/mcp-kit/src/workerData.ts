/**
 * Public data for a server on Cloudflare Workers (docs/configuration.md, A
 * public server on Cloudflare Workers). The data is built outside the Worker,
 * by the server's own code in a scheduled job, and uploaded; the Worker only
 * reads it, through bindings its worker.json declares:
 *
 * - `MCP_DATA`, an R2 bucket, for data kept as gzip objects, read whole
 *   (gunzipInto) or a part at a time (dataPack.ts);
 * - D1 databases, for data a server queries (two of them, a blue and a green).
 *
 * Blue/green: the job writes the idle slot (`<server>/blue.<ext>` or
 * `<server>/green.<ext>`), checks it, and only then rewrites the pointer
 * `<server>/current.json`. A Worker follows the pointer (followPointer): it
 * re-reads it at most once a minute, loads the object only when it changed,
 * and keeps answering from the data it has while a new one loads or when the
 * new one cannot be loaded. A failed build never touches the live slot.
 *
 * Nothing here names a Node module: it runs in the Worker's bundle. The
 * builder's side, which writes the object and the pointer without its key, is
 * writeDataObject (dataObject.ts).
 */

/** The R2 bucket binding every data server declares. */
export const DATA_BINDING = "MCP_DATA";

/** An object as R2 gives it back: its bytes as a stream, and what the bucket knows about it. */
export type DataObject = { readonly body: ReadableStream<Uint8Array>; readonly size: number; readonly etag: string };

/** What part of an object to read: R2's own shape. */
export type DataRange = { readonly offset: number; readonly length: number };

/** The part of an R2 bucket a Worker reads with. With a `range`, the body is those bytes only; `size` and `etag` stay the whole object's. */
export type DataBucket = { readonly get: (key: string, options?: { readonly range?: DataRange }) => Promise<DataObject | null> };

/** A prepared D1 statement, as far as a server reads with it. */
export type D1StatementLike = {
  readonly bind: (...values: readonly unknown[]) => D1StatementLike;
  readonly all: <T = Record<string, unknown>>() => Promise<{ readonly results: T[] }>;
  readonly first: <T = Record<string, unknown>>() => Promise<T | null>;
  readonly raw: <T = unknown[]>() => Promise<T[]>;
};

/** The part of a D1 database a Worker reads with. */
export type D1Like = {
  readonly prepare: (sql: string) => D1StatementLike;
  readonly batch: <T = unknown>(statements: readonly D1StatementLike[]) => Promise<T[]>;
};

type Env = Readonly<Record<string, unknown>> | undefined;

const notBound = (name: string): Error => new Error(`${name} is not bound: declare it in worker.json and bind it in the deployment`);

/** The R2 bucket bound under `name` in the Worker's `env`, or a throw that says what is missing. */
export const bucketOf = (env: Env, name: string = DATA_BINDING): DataBucket => {
  const binding = env?.[name];
  if (binding === undefined || binding === null) throw notBound(name);
  if (typeof (binding as Partial<DataBucket>).get !== "function") throw new Error(`${name} is not an R2 bucket binding: declare it under r2_buckets in worker.json`);
  return binding as DataBucket;
};

/** The D1 database bound under `name` in the Worker's `env`, or a throw that says what is missing. */
export const d1Of = (env: Env, name: string): D1Like => {
  const binding = env?.[name];
  if (binding === undefined || binding === null) throw notBound(name);
  if (typeof (binding as Partial<D1Like>).prepare !== "function") throw new Error(`${name} is not a D1 database binding: declare it under d1_databases in worker.json`);
  return binding as D1Like;
};

/** What the pointer says about the data it points at, and where it came from. */
type PointerCommon = { readonly format: string; readonly built_at: string; readonly source: Readonly<Record<string, unknown>> };

/** A data object in the bucket: its key, its uncompressed size, and the SHA-256 of the stored (gzip) object. */
export type ObjectPointer = PointerCommon & { readonly key: string; readonly bytes: number; readonly sha256: string; readonly binding?: undefined };

/** A D1 database: the binding that holds the live data. */
export type BindingPointer = PointerCommon & { readonly binding: string; readonly key?: undefined; readonly bytes?: undefined; readonly sha256?: undefined };

/** `<server>/current.json`. */
export type DataPointer = ObjectPointer | BindingPointer;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORMAT = /^[a-z0-9][a-z0-9-]*\/[1-9][0-9]*$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const SHA256 = /^[0-9a-f]{64}$/;
const KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** Whether `text` names a format as a pointer writes it: `<server>/<n>`. */
export const isFormat = (text: string): boolean => FORMAT.test(text);

/**
 * A pointer as the job wrote it, checked: a format (`<server>/<n>`), a UTC
 * build time, a source object, and either `key` (under the server's own
 * folder, the format's name), `bytes` and `sha256` (a bucket object) or
 * `binding` (a D1 database), never both. The sha256 is the object's identity:
 * a new one means new data. The uploader checks the object against it; the
 * Worker does not hash what it reads.
 */
export const parsePointer = (text: string): DataPointer => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("the data pointer is not JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("the data pointer is not a JSON object");
  const p = raw as Record<string, unknown>;
  const { format, built_at: builtAt, source, key, bytes, sha256, binding } = p;
  if (typeof format !== "string" || !FORMAT.test(format)) throw new Error("the data pointer's format is not <server>/<n>");
  if (typeof builtAt !== "string" || !ISO_UTC.test(builtAt) || Number.isNaN(Date.parse(builtAt))) throw new Error("the data pointer's built_at is not an ISO UTC time");
  if (typeof source !== "object" || source === null || Array.isArray(source)) throw new Error("the data pointer's source is not an object");
  const common = { format, built_at: builtAt, source: source as Readonly<Record<string, unknown>> };
  if (binding !== undefined) {
    if (key !== undefined || bytes !== undefined || sha256 !== undefined) throw new Error("the data pointer names a binding and an object (key, bytes, sha256): it holds one of the two");
    if (typeof binding !== "string" || !IDENTIFIER.test(binding)) throw new Error("the data pointer's binding is not an identifier");
    return { ...common, binding };
  }
  if (typeof key !== "string" || !KEY.test(key) || key.includes("..") || key.includes("//") || key.endsWith("/")) throw new Error("the data pointer's key is not an object key");
  if (!key.startsWith(`${format.slice(0, format.indexOf("/"))}/`)) throw new Error(`the data pointer's key ${key} is not under ${format.slice(0, format.indexOf("/"))}/`);
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) throw new Error("the data pointer's bytes is not a size");
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw new Error("the data pointer's sha256 is not 64 lowercase hex digits");
  return { ...common, key, bytes, sha256 };
};

/** The most an object may decompress to: an isolate has 128 MB, so a pointer asking for more is wrong. */
export const MAX_DATA_BYTES = 512 * 1024 * 1024;

/**
 * Gunzips a stream into one preallocated array of exactly `bytes`, so the
 * heap holds the data once (never the compressed object, the chunks and the
 * joined result at the same time). A stream that decompresses to more or to
 * fewer bytes than `bytes` is a throw: the pointer and the object disagree.
 * The source is pumped into the decompressor by hand, so that on any failure
 * (a bad size, corrupt gzip, too much output) the source itself is cancelled
 * and R2 stops sending.
 */
export const gunzipInto = async (body: ReadableStream<Uint8Array>, bytes: number): Promise<Uint8Array> => {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_DATA_BYTES) {
    await body.cancel().catch(() => undefined);
    throw new Error(`gunzipInto: ${bytes} is not a size from 0 to ${MAX_DATA_BYTES} bytes`);
  }
  const out = new Uint8Array(bytes);
  const source = body.getReader();
  const { readable, writable } = new DecompressionStream("gzip");
  const writer = writable.getWriter();
  const reader = readable.getReader();
  const pumped = (async (): Promise<void> => {
    try {
      for (;;) {
        const { done, value } = await source.read();
        if (done) return await writer.close();
        await writer.write(value);
      }
    } catch (error: unknown) {
      await writer.abort(error).catch(() => undefined);
      throw error;
    }
  })();
  pumped.catch(() => undefined);
  try {
    let at = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (at + value.length > bytes) throw new Error(`the object is longer than the ${bytes} bytes its pointer says`);
      out.set(value, at);
      at += value.length;
    }
    await pumped;
    if (at !== bytes) throw new Error(`the object is ${at} bytes, not the ${bytes} its pointer says`);
    return out;
  } catch (error: unknown) {
    await source.cancel(error).catch(() => undefined);
    await writer.abort(error).catch(() => undefined);
    await reader.cancel(error).catch(() => undefined);
    throw error;
  }
};

/** A pointer is small; one that is not is not a pointer. */
const POINTER_MAX_BYTES = 65_536;

const readText = async (body: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > POINTER_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`the data pointer is larger than ${POINTER_MAX_BYTES} bytes`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  chunks.reduce((offset, chunk) => (all.set(chunk, offset), offset + chunk.length), 0);
  return new TextDecoder().decode(all);
};

/** What a follower answers with: the loaded data, the pointer it came from, and when it is not the newest, why. */
export type Followed<T> = { readonly value: T; readonly pointer: DataPointer; readonly stale?: string };

export type FollowOptions<T> = {
  /** The server's folder in the bucket: the pointer is `<server>/current.json`. */
  readonly server: string;
  /** The formats this code reads; a pointer to any other is refused. */
  readonly formats: readonly string[];
  /** Loads what the pointer points at. Called only when its key, sha256 or binding changed. */
  readonly load: (bucket: DataBucket, pointer: DataPointer) => Promise<T>;
  /** How long the pointer is trusted before it is read again (default a minute). */
  readonly ttlMs?: number;
  /** The clock, in milliseconds (default Date.now). */
  readonly now?: () => number;
};

/** The part of a Worker's ExecutionContext that keeps a request's work alive after its answer. */
export type WorkerContext = { readonly waitUntil: (promise: Promise<unknown>) => void };

export type Follower<T> = {
  /**
   * Hands the follower the bucket (the Worker's binding reaches code only with
   * a request) and, when there is one, the request's context. Called at every
   * request; the latest wins.
   */
  readonly bind: (bucket: DataBucket, ctx?: WorkerContext) => void;
  /**
   * The data to answer with now: from memory when the pointer was read within
   * the ttl. When it was not, and data is held, the request answers from what
   * is held and the read and the load run in the context's `waitUntil` (without
   * a context, the request waits for them); with nothing held it waits.
   */
  readonly current: () => Promise<Followed<T>>;
  /**
   * The data after reading the pointer again now, whatever the ttl, and waiting
   * for the load: for a caller that found the object it holds a pointer to
   * replaced (dataPack.ts). As with `current`, a pointer or data that cannot be
   * read leaves what is held in place, with `stale` saying why.
   */
  readonly renew: () => Promise<Followed<T>>;
  /** What is held now, without reading anything. */
  readonly peek: () => Followed<T> | undefined;
};

/**
 * How long a load may run before the next request takes it over and loads the data itself, and how often a request
 * with no data looks again while it waits for one. A load whose request ended never ends, so the one taking over
 * restarts every waiter's wait: one load runs at a time, besides one that will never end.
 */
export const COLD_WAIT_MS = 10_000;
const COLD_POLL_MS = 25;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const hasWaitUntil = (ctx: unknown): ctx is WorkerContext => typeof (ctx as Partial<WorkerContext> | undefined)?.waitUntil === "function";

const sameData = (a: DataPointer, b: DataPointer): boolean => a.key === b.key && a.sha256 === b.sha256 && a.binding === b.binding;

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Follows `<server>/current.json`. The pointer is read at most once per ttl
 * (one small get), the object loaded only when the pointer's key, sha256 or
 * binding changed, and one load runs at a time. The request that finds the
 * data out of date answers from what is held, and the read and the load run in
 * its context's `waitUntil` (a Worker's I/O belongs to the request that
 * started it, so it is never left to no request; with no context it waits for
 * them instead). While one runs, others answer from what is held too.
 *
 * Requests share plain values only, never a promise: in a Worker a promise
 * never settles in another request once the one that made it has ended. The
 * load in flight is a record of when it began; with nothing held, a request
 * waits for it on timers of its own, and fails with the error that load
 * recorded, if it failed. A load running longer than COLD_WAIT_MS is taken to
 * belong to a request that ended: the next request starts another in its
 * place; what the old one brings later is kept unless a later load's is held. A load that fails, or a
 * pointer that cannot be read or is a format this code does not know, leaves
 * what is held in place and says why in `stale`; the next attempt is a ttl
 * later. With nothing ever loaded, the error is the answer, and the next
 * request tries again.
 */
export const followPointer = <T>({ server, formats, load, ttlMs = 60_000, now = Date.now }: FollowOptions<T>): Follower<T> => {
  /** A load: when it began, and its number, which a later load's is above. */
  type Loading = { readonly since: number; readonly number: number };
  const counted = { loads: 0, held: 0 };
  const state: {
    bucket?: DataBucket;
    ctx: WorkerContext | undefined;
    held?: Followed<T>;
    checkedAt: number;
    loading: Loading | undefined;
    /** The last load that failed with nothing held, and its error: what the requests waiting for it answer with. */
    failed: { readonly load: Loading; readonly error: unknown } | undefined;
  } = { checkedAt: 0, loading: undefined, failed: undefined, ctx: undefined };

  /**
   * Reads the pointer and loads what changed. What it found is kept when nothing is held or it began after the load
   * whose data is held, so a slow load taken over still delivers; its failure counts only while it is the load in flight.
   */
  const refresh = async (bucket: DataBucket, mine: Loading): Promise<void> => {
    const current = (): boolean => state.loading === mine;
    const keep = (value: Followed<T>): void => {
      if (state.held !== undefined && mine.number <= counted.held) return;
      state.held = value;
      counted.held = mine.number;
      state.checkedAt = now();
    };
    try {
      const object = await bucket.get(`${server}/current.json`);
      if (object === null) throw new Error(`${server}/current.json is not in the bucket: no data has been published`);
      const pointer = parsePointer(await readText(object.body));
      if (!pointer.format.startsWith(`${server}/`) || (pointer.key !== undefined && !pointer.key.startsWith(`${server}/`))) throw new Error(`the data pointer is not for ${server}: its format is ${pointer.format}${pointer.key === undefined ? "" : ` and its key ${pointer.key}`}`);
      if (!formats.includes(pointer.format)) throw new Error(`the data is in format ${pointer.format}, and this server reads ${formats.join(", ")}`);
      const held = state.held;
      if (held !== undefined && sameData(held.pointer, pointer)) {
        keep({ value: held.value, pointer });
      } else {
        keep({ value: await load(bucket, pointer), pointer });
      }
    } catch (error: unknown) {
      if (!current()) return;
      const held = state.held;
      if (held === undefined) throw new Error(`${server}: there is no data to answer with: ${reason(error)}`);
      state.checkedAt = now();
      state.held = { value: held.value, pointer: held.pointer, stale: `the data is from ${held.pointer.built_at}, and newer data could not be loaded: ${reason(error)}` };
    }
  };

  /** Starts a load in place of any in flight; the promise is for the request that starts it alone. */
  const start = (bucket: DataBucket): Promise<void> => {
    counted.loads += 1;
    const mine: Loading = { since: now(), number: counted.loads };
    state.loading = mine;
    return refresh(bucket, mine).then(
      () => {
        if (state.loading === mine) state.loading = undefined;
      },
      (error: unknown) => {
        if (state.loading === mine) state.loading = undefined;
        state.failed = { load: mine, error };
        throw error;
      },
    );
  };

  const answer = (): Followed<T> => {
    const held = state.held;
    if (held === undefined) throw new Error(`${server}: there is no data to answer with`);
    return held;
  };

  const overdue = (loading: Loading): boolean => now() - loading.since >= COLD_WAIT_MS;

  return {
    renew: async () => {
      if (state.bucket === undefined) throw new Error(`${server}: the data bucket was never bound`);
      await start(state.bucket);
      return answer();
    },
    bind: (bucket, ctx) => {
      state.bucket = bucket;
      state.ctx = hasWaitUntil(ctx) ? ctx : undefined;
    },
    peek: () => state.held,
    current: async () => {
      const { bucket } = state;
      if (bucket === undefined) throw new Error(`${server}: the data bucket was never bound`);
      if (state.held !== undefined && now() - state.checkedAt < ttlMs) return answer();
      let loading = state.loading;
      if (loading === undefined || overdue(loading)) {
        const run = start(bucket);
        // Data is held: answer with it, and let the request's context keep the read and the load alive. A refresh with data held never rejects.
        if (state.held !== undefined && state.ctx !== undefined) state.ctx.waitUntil(run.catch(() => undefined));
        else await run;
        return answer();
      }
      if (state.held !== undefined) return answer();
      // Nothing held, and another request is loading it: wait on this request's own timer, never on that load's promise.
      for (;;) {
        await pause(COLD_POLL_MS);
        if (state.held !== undefined) return answer();
        if (state.failed?.load === loading) throw state.failed.error;
        const now_ = state.loading;
        if (now_ !== undefined && now_ !== loading) {
          loading = now_; // another request took the load over: wait for that one, from its start
        } else if (now_ === undefined || overdue(now_)) {
          await start(bucket);
          return answer();
        }
      }
    },
  };
};
