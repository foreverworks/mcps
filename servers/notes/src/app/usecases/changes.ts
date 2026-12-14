import { fail, gone, inputError } from "../../domain/errors.js";
import { eventView, topicProblem, type Topic } from "../../domain/events.js";
import { caller, layersToRead, type Caller } from "../access.js";
import type { Deps, EventPage, EventQuery } from "../ports.js";

export const DEFAULT_CHANGES = 100;
export const MAX_CHANGES = 500;

export type ChangesArgs = {
  readonly topic?: Topic;
  /** A cursor, `now` for the newest, or omitted for the oldest event kept. */
  readonly since?: number | "now";
  readonly limit?: number;
  /** Whether the caller's own changes are in the answer. */
  readonly includeSelf: boolean;
};

/** Where a call looks: the layers the client may read and the narrowing of the topic. Refuses (`forbidden`) a topic whose layer the client may not read. */
export const scopeOf = (who: Caller, topic: Topic | undefined): Pick<EventQuery, "layers" | "path" | "prefix"> => {
  if (topic === undefined) return { layers: layersToRead(who, undefined) };
  const problem = topicProblem(topic);
  if (problem !== undefined) return fail(inputError(`topic: ${problem}`));
  return { layers: layersToRead(who, topic.layer), path: topic.path, prefix: topic.prefix };
};

/** What the store is asked for, once the caller and the topic are settled. */
export const queryOf = (who: Caller, a: ChangesArgs): EventQuery => ({
  ...scopeOf(who, a.topic),
  since: a.since,
  excludeActor: a.includeSelf ? undefined : who.client,
  limit: Math.min(a.limit ?? DEFAULT_CHANGES, MAX_CHANGES),
});

/** The answer of the tool and of a long poll: events, the cursor to continue from, and whether more follow. */
export const answerOf = (query: EventQuery, page: EventPage) => {
  const last = page.events.at(-1)?.seq;
  const since = typeof query.since === "number" ? query.since : 0;
  // Caught up: nothing in scope lies beyond the page, so the cursor moves to the newest event there is (the caller's own included).
  const cursor = page.hasMore ? (last ?? since) : Math.max(last ?? 0, page.head, since);
  return { events: page.events.map(eventView), next_cursor: cursor, has_more: page.hasMore };
};

/** Refuses (`gone`) a cursor from before the oldest event kept in these layers: events between it and now are lost, so the client must read in full. */
export const checkNotGone = (query: EventQuery, page: EventPage): void => {
  if (typeof query.since === "number" && query.since > 0 && query.since < page.pruned) {
    return fail(gone(`cursor ${query.since} is older than the events kept (the newest removed is ${page.pruned})`, page.pruned));
  }
};

/**
 * The events after a cursor, without waiting: only those of notes the client may read (the rights of `get`),
 * oldest first, and the cursor to ask from next. The caller's own changes are in unless `includeSelf` is false.
 */
export const changes = async (deps: Deps, a: ChangesArgs) => {
  const who = await caller(deps);
  const query = queryOf(who, a);
  if (query.layers.length === 0) return { events: [], next_cursor: typeof query.since === "number" ? query.since : 0, has_more: false };
  const page = await deps.store.events(query);
  checkNotGone(query, page);
  return answerOf(query, page);
};
