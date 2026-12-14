import type { ServerResponse } from "node:http";

import { openEventStream, type GetCall } from "@foreverworks/mcp-kit";

import { caller, type Caller } from "../app/access.js";
import type { Deps, EventQuery } from "../app/ports.js";
import { answerOf, checkNotGone, DEFAULT_CHANGES, MAX_CHANGES, queryOf, type ChangesArgs } from "../app/usecases/changes.js";
import { asAppError, inputError, remedyFor, fail, type AppError } from "../domain/errors.js";
import { eventMatches, eventView, parseTopic, type NoteEvent, type Topic } from "../domain/events.js";

/** How long a long poll waits for a change when the request does not say, and the longest it may be asked to. */
export const DEFAULT_WAIT_SECONDS = 25;
export const MAX_WAIT_SECONDS = 55;

type Asked = {
  readonly topic: Topic | undefined;
  /** A cursor, or `now`: a stream or poll that names none starts from the present. */
  readonly since: number | "now";
  readonly includeSelf: boolean;
  readonly limit: number;
  readonly wait: number;
  readonly stream: boolean;
};

const STATUS: Readonly<Record<AppError["kind"], number>> = {
  config: 500,
  input: 400,
  forbidden: 403,
  not_found: 404,
  exists: 409,
  stale: 409,
  too_large: 413,
  unresolved_links: 422,
  gone: 410,
  database: 503,
};

const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(`${JSON.stringify(body)}\n`);
};

const sendError = (res: ServerResponse, error: AppError): void => {
  sendJson(res, STATUS[error.kind], { error: { ...error, remedy: remedyFor(error) } });
};

const integer = (text: string | null | undefined, what: string): number | undefined => {
  if (text === null || text === undefined || text.trim() === "") return undefined;
  const n = Number(text);
  return Number.isInteger(n) && n >= 0 ? n : fail(inputError(`${what} is not a whole number from 0: ${text}`));
};

const flag = (text: string | null): boolean => text !== null && ["1", "true", "yes"].includes(text.toLowerCase());

/** The request's parameters: `topic` (`shared`, `shared:notes/`, `shared:notes/a.md`), `since` or the Last-Event-ID header, `include_self`, `limit`, `wait` (seconds, a long poll only). */
const askedOf = (call: GetCall): Asked => {
  const q = call.url.searchParams;
  const text = q.get("topic");
  const parsed = text === null || text === "" ? undefined : parseTopic(text);
  if (parsed !== undefined && "problem" in parsed) return fail(inputError(`topic: ${parsed.problem}`));
  const header = call.req.headers["last-event-id"];
  const lastEventId = integer(typeof header === "string" ? header : undefined, "Last-Event-ID");
  const sinceParam = q.get("since");
  const since = sinceParam === "now" ? "now" : (integer(sinceParam, "since") ?? lastEventId ?? "now");
  const accept = call.req.headers.accept ?? "";
  return {
    topic: parsed,
    since,
    includeSelf: flag(q.get("include_self")),
    limit: Math.min(integer(q.get("limit"), "limit") ?? DEFAULT_CHANGES, MAX_CHANGES),
    wait: Math.min(integer(q.get("wait"), "wait") ?? DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS),
    stream: accept.includes("text/event-stream"),
  };
};

/** Whether a new event is for this caller's feed: a layer it may read, the topic's note or folder, and not its own change unless it asked for those. */
const isForCaller = (query: EventQuery, who: Caller) => (event: NoteEvent): boolean =>
  query.layers.includes(event.layer) && eventMatches(event, query) && (query.excludeActor === undefined || event.actor !== who.client);

const argsOf = (a: Asked, since: number | "now"): ChangesArgs => ({ ...(a.topic === undefined ? {} : { topic: a.topic }), since, limit: a.limit, includeSelf: a.includeSelf });

/**
 * `GET <mcp path>/events`, the change feed over plain HTTP: a Server-Sent Events stream when the request accepts
 * `text/event-stream`, resumed after a drop by the standard `Last-Event-ID` header (a note's `seq`); otherwise one
 * JSON answer, as the `changes` tool gives it, held open until the first change or `wait` seconds. The caller sees
 * only the notes it may read, and not its own changes unless `include_self=1`. A cursor older than the events kept
 * is `410` with the error body, before any stream starts.
 */
export const eventsRoute = (deps: Deps) => async (call: GetCall): Promise<void> => {
  try {
    const asked = askedOf(call);
    if (asked.stream) await stream(deps, call, asked);
    else await poll(deps, call, asked);
  } catch (thrown: unknown) {
    const known = asAppError(thrown);
    if (known === undefined) throw thrown;
    if (call.res.headersSent) call.res.end();
    else sendError(call.res, known);
  }
};

const poll = async (deps: Deps, call: GetCall, asked: Asked): Promise<void> => {
  const who = await caller(deps);
  const query = queryOf(who, argsOf(asked, asked.since));
  const forMe = isForCaller(query, who);
  let woken = false;
  let wake: (() => void) | undefined;
  const unwatch =
    asked.wait === 0
      ? undefined
      : await deps.store.watch((events) => {
          if (!events.some(forMe)) return;
          woken = true;
          wake?.();
        });
  const until = Date.now() + asked.wait * 1000;
  try {
    let since = asked.since;
    for (;;) {
      woken = false;
      const q = queryOf(who, argsOf(asked, since));
      const page = q.layers.length === 0 ? { events: [], hasMore: false, head: 0, pruned: 0 } : await deps.store.events(q);
      checkNotGone(q, page);
      const answer = answerOf(q, page);
      const left = until - Date.now();
      if (answer.events.length > 0 || unwatch === undefined || left <= 0 || call.signal.aborted) return sendJson(call.res, 200, answer);
      since = answer.next_cursor;
      if (!woken) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, left);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
          call.signal.addEventListener("abort", wake, { once: true });
        });
        wake = undefined;
      }
    }
  } finally {
    unwatch?.();
  }
};

/** The most events kept for a stream while its replay is still being sent. */
const MAX_HELD = 10_000;

const stream = async (deps: Deps, call: GetCall, asked: Asked): Promise<void> => {
  const who = await caller(deps);
  const query = queryOf(who, argsOf(asked, asked.since));
  const forMe = isForCaller(query, who);
  // Waiting starts before the replay, so a change made meanwhile is held, not lost; what the replay already sent is dropped.
  // Held events are bounded: a replay so long that more than this arrived meanwhile ends the stream, and the client resumes from what it got.
  const held: NoteEvent[] = [];
  let overflowed = false;
  let sink: ((event: NoteEvent) => void) | undefined;
  const unwatch = await deps.store.watch((events) => {
    for (const event of events.filter(forMe)) {
      if (sink !== undefined) sink(event);
      else if (held.length < MAX_HELD) held.push(event);
      else overflowed = true;
    }
  });
  try {
    // The first page is read before the headers go out: a cursor that is gone is a 410, not a stream that ends at once.
    let q = query;
    let page = query.layers.length === 0 ? { events: [], hasMore: false, head: 0, pruned: 0 } : await deps.store.events(q);
    checkNotGone(q, page);
    const out = openEventStream(call.res, call.signal);
    let sent = typeof query.since === "number" ? query.since : 0;
    const emit = (event: NoteEvent): void => {
      if (event.seq <= sent) return;
      sent = event.seq;
      out.send({ id: event.seq, event: "change", data: JSON.stringify(eventView(event)) });
    };
    for (;;) {
      // The client left during the replay: nothing to send to, so nothing more is read for it.
      if (call.signal.aborted || call.res.destroyed || overflowed) return out.end();
      for (const event of page.events) emit(event);
      const answer = answerOf(q, page);
      if (!page.hasMore) {
        sent = Math.max(sent, answer.next_cursor);
        // Caught up: tells the client the cursor to resume from, which it may keep even when no change follows.
        out.send({ id: sent, event: "ready", data: JSON.stringify({ cursor: sent }) });
        break;
      }
      q = { ...q, since: answer.next_cursor };
      page = await deps.store.events(q);
    }
    if (overflowed) return out.end();
    sink = emit;
    for (const event of held.splice(0)) emit(event);
    await new Promise<void>((resolve) => {
      if (call.signal.aborted) return resolve();
      call.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    out.end();
  } finally {
    unwatch();
  }
};
