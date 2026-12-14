import { makeSseReader } from "@foreverworks/mcp-kit";

import { makeBatcher, type Timers } from "./batch.js";
import { markNeedsReread, readSaved, writeCursor } from "./state.js";

export type WatchOptions = {
  /** The server's MCP address, such as https://notes.example.com/mcp: the feed is at its /events. */
  readonly url: string;
  readonly token: string;
  /** Text form of the topic: `shared`, `shared:notes/` or `shared:notes/a.md`; empty for every layer the token may read. */
  readonly topic: string;
  readonly includeSelf: boolean;
  /** Exit after the first batch of events. */
  readonly once: boolean;
  /** The batching window, in seconds. */
  readonly windowSeconds: number;
  /** A cursor to start from, in place of the saved one; `now` starts from the present. */
  readonly since?: number | "now";
  readonly cursorFile: string;
};

export type WatchEnv = {
  readonly fetch: typeof fetch;
  /** One line to stdout. */
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly timers: Timers;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
};

/** How the watch ended: 0 done (or stopped), 2 refused (a bad token or topic, a server error), 3 the saved cursor is older than the events kept. */
export type Ended = 0 | 2 | 3;

const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;

export const eventsUrl = (base: string, topic: string, includeSelf: boolean, since: number | "now" | undefined): URL => {
  const url = new URL(base.replace(/\/+$/u, "") + "/events");
  if (topic !== "") url.searchParams.set("topic", topic);
  if (includeSelf) url.searchParams.set("include_self", "1");
  if (since !== undefined) url.searchParams.set("since", String(since));
  return url;
};

type Change = { readonly seq: number; readonly line: string };

/**
 * Reads the server's event stream and prints one JSON line per change, resuming from the cursor it keeps for the
 * topic and reconnecting when the connection drops. The cursor moves only past what was printed.
 */
export const watch = async (options: WatchOptions, env: WatchEnv): Promise<Ended> => {
  const note = { url: options.url, topic: options.topic };
  /** The last change the server sent, which a reconnect resumes after. */
  const saved = options.since === undefined ? await readSaved(options.cursorFile) : { needsReread: false };
  if (saved.needsReread) {
    // The cursor that was kept is older than the events the server keeps, and nothing was read again since: starting from
    // "now" here would hide what was missed, so the person says where to start.
    env.err("notes: the saved cursor was older than the events the server keeps. Read the notes again in full (list or export), then run again with --since now");
    return 3;
  }
  let received = options.since === undefined ? saved.cursor : typeof options.since === "number" ? options.since : undefined;
  // An explicit --since is the one write that may move the cursor back; every other write only moves it forward.
  let force = options.since !== undefined;
  let ended: Ended | undefined;
  // The cursor is written one at a time and in order, and the watch does not end before the last write has.
  let writing: Promise<void> = Promise.resolve();
  const save = (cursor: number): void => {
    const forced = force;
    force = false;
    writing = writing.then(() => writeCursor(options.cursorFile, cursor, note, { force: forced })).catch((error: unknown) => env.err(`notes: could not save the cursor: ${error instanceof Error ? error.message : String(error)}`));
  };
  // A cursor the person gave is kept at once, so a stop before any change still resumes from it.
  if (typeof options.since === "number") save(options.since);
  const finish = new AbortController();
  const stop = (code: Ended): void => {
    ended ??= code;
    finish.abort();
  };
  env.signal.addEventListener("abort", () => stop(0), { once: true });

  const batcher = makeBatcher<Change>(
    options.windowSeconds * 1000,
    (batch) => {
      for (const change of batch) env.out(change.line);
      const last = batch.at(-1)?.seq;
      if (last !== undefined) {
        save(last);
      }
      if (options.once) stop(0);
    },
    env.timers,
  );

  let retry = RETRY_MIN_MS;
  while (ended === undefined) {
    const url = eventsUrl(options.url, options.topic, options.includeSelf, received === undefined ? (options.since === "now" ? "now" : undefined) : undefined);
    let response: Response;
    try {
      response = await env.fetch(url, {
        headers: { authorization: `Bearer ${options.token}`, accept: "text/event-stream", ...(received === undefined ? {} : { "last-event-id": String(received) }) },
        signal: finish.signal,
      });
    } catch (error: unknown) {
      if (ended !== undefined) break;
      env.err(`notes: cannot reach the server (${error instanceof Error ? error.message : String(error)}); trying again in ${Math.round(retry / 1000)} s`);
      await env.sleep(retry, finish.signal).catch(() => undefined);
      retry = Math.min(retry * 2, RETRY_MAX_MS);
      continue;
    }
    if (response.status === 410) {
      env.out((await response.text()).trim());
      await writing;
      await markNeedsReread(options.cursorFile, note);
      batcher.stop();
      return 3;
    }
    if (!response.ok || response.body === null) {
      const detail = (await response.text().catch(() => "")).trim();
      if (response.status >= 500 || response.status === 429) {
        env.err(`notes: the server answered ${response.status}; trying again in ${Math.round(retry / 1000)} s`);
        await env.sleep(retry, finish.signal).catch(() => undefined);
        retry = Math.min(retry * 2, RETRY_MAX_MS);
        continue;
      }
      env.err(`notes: the server answered ${response.status}${detail === "" ? "" : `: ${detail}`}`);
      batcher.stop();
      await writing;
      return 2;
    }
    retry = RETRY_MIN_MS;
    const reader = makeSseReader();
    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        const changes: Change[] = [];
        for (const event of reader.push(decoder.decode(chunk, { stream: true }))) {
          if (event.event === "change") {
            const seq = Number(event.id ?? "");
            if (Number.isInteger(seq)) changes.push({ seq, line: event.data });
          } else if (event.event === "ready" && event.id !== undefined && received === undefined) {
            // No cursor yet: the stream says where "now" is, so a restart before any change still resumes from here.
            const cursor = Number(event.id);
            if (Number.isInteger(cursor)) {
              received = cursor;
              save(cursor);
            }
          }
        }
        if (changes.length > 0) {
          received = changes.at(-1)?.seq ?? received;
          batcher.add(changes);
        }
        if (ended !== undefined) break;
      }
    } catch (error: unknown) {
      if (ended === undefined) env.err(`notes: the connection dropped (${error instanceof Error ? error.message : String(error)}); reconnecting`);
    }
    if (ended === undefined) await env.sleep(RETRY_MIN_MS, finish.signal).catch(() => undefined);
  }
  // A stop (not a --once) lets the window's held changes go out first, so none are left unprinted with the cursor behind them.
  if (!options.once) batcher.flush();
  batcher.stop();
  await writing;
  return ended;
};
