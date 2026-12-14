import type { NotesConfig } from "../domain/config.js";
import type { EventKind, Narrowing, NoteEvent } from "../domain/events.js";
import type { Candidate, Resolution } from "../domain/links.js";
import type { IndexEntry } from "../domain/indexing.js";
import type { Derived, NoteRecord } from "../domain/note.js";

/** Why a version exists. */
export type Op = "create" | "revive" | "update" | "restore" | "rename" | "archive";

/** The feed's line for a change: what it was and, for a rename, where the note came from. */
export type EventDraft = { readonly kind: EventKind; readonly fromPath: string | null };

/** One change to one note: the next version of it. */
export type Change = {
  readonly layer: string;
  readonly path: string;
  readonly content: string;
  readonly derived: Derived;
  readonly version: number;
  readonly archived: boolean;
  readonly op: Op;
  readonly by: string;
  readonly at: Date;
  /** The links of the new version, resolved; none for an archived note. */
  readonly links: readonly Resolution[];
  /** The index entries of the new version: those of an index note, none for any other note and for an archived one. They replace what the path had. */
  readonly indexEntries: readonly IndexEntry[];
  /** What the change feed records for it, in the same transaction; none when the change is not one a reader of the feed sees (the old half of a rename). */
  readonly event: EventDraft | undefined;
};

/**
 * What a write may do inside its transaction. Every write is serialised: the
 * transaction holds the store's one write lock from its start, so changes get
 * their `seq` in the order they become visible.
 */
export type WriteTx = {
  /** The note at a path, live or archived, with its row locked. */
  readonly current: (layer: string, path: string) => Promise<NoteRecord | undefined>;
  /** The live notes of a layer whose name or file stem is one of these texts. */
  readonly candidates: (layer: string, texts: readonly string[]) => Promise<readonly Candidate[]>;
  /** Writes the version: the note's row, its history, its links. Returns the note as stored. */
  readonly save: (change: Change) => Promise<NoteRecord>;
  /** Settles again where the links with these texts point, after a note appeared, went or changed its name. */
  readonly reresolve: (layer: string, texts: readonly string[]) => Promise<void>;
  /** Replaces the index entries kept for an index note, without a new version of the note. */
  /** The index entries kept for an index note, in order. */
  readonly indexEntries: (layer: string, path: string) => Promise<readonly IndexEntry[]>;
  readonly setIndexEntries: (layer: string, path: string, entries: readonly IndexEntry[]) => Promise<void>;
};

export type ListQuery = {
  readonly layers: readonly string[];
  readonly type: string | undefined;
  readonly prefix: string | undefined;
  readonly since: number | undefined;
  readonly includeArchived: boolean;
  readonly limit: number;
};

export type ListItem = {
  readonly layer: string;
  readonly path: string;
  readonly name: string | null;
  readonly description: string | null;
  readonly type: string | null;
  readonly version: number;
  readonly sha256: string;
  readonly archived: boolean;
  readonly seq: number;
  readonly bytes: number;
  readonly updatedAt: string;
  readonly updatedBy: string;
};

export type SearchQuery = {
  readonly query: string;
  readonly layers: readonly string[];
  readonly type: string | undefined;
  readonly limit: number;
};

export type Hit = {
  readonly layer: string;
  readonly path: string;
  readonly name: string | null;
  readonly description: string | null;
  readonly type: string | null;
  readonly version: number;
  readonly score: number;
  readonly snippet: string;
};

export type Version = {
  readonly version: number;
  readonly content: string;
  readonly sha256: string;
  readonly archived: boolean;
  readonly op: Op;
  readonly updatedAt: string;
  readonly updatedBy: string;
};

export type Exported = {
  readonly path: string;
  readonly content: string;
  readonly sha256: string;
  readonly version: number;
  readonly archived: boolean;
  readonly seq: number;
};

export type IndexQuery = {
  readonly layer: string;
  readonly indexPath: string | undefined;
  readonly target: string | undefined;
  readonly section: string | undefined;
  readonly limit: number;
  /** Only entries after this one, in the order of the index notes' paths and positions. */
  readonly after: IndexCursor | undefined;
};

/** Where a page of index entries stopped. */
export type IndexCursor = { readonly indexPath: string; readonly position: number };

/** An index entry with the index note it belongs to. */
export type IndexRow = IndexEntry & { readonly indexPath: string };
export type EventQuery = Narrowing & {
  /** The layers to read: the ones the client may read, narrowed to the topic's. */
  readonly layers: readonly string[];
  /** A cursor: only events after it; `now` is the newest event in scope, so nothing is returned and the cursor is where a client starts watching. Omitted: from the oldest event kept. */
  readonly since: number | "now" | undefined;
  /** Leave out events made by this client. */
  readonly excludeActor: string | undefined;
  readonly limit: number;
};

export type EventPage = {
  readonly events: readonly NoteEvent[];
  readonly hasMore: boolean;
  /** The newest event in the query's layers and topic, whoever made it and whatever the cursor: a client that is caught up may move its cursor there. */
  readonly head: number;
  /** The newest event that retention removed from these layers (0: none): a cursor below it has lost events. */
  readonly pruned: number;
};

export type Store = {
  readonly get: (layer: string, path: string) => Promise<NoteRecord | undefined>;
  readonly list: (query: ListQuery) => Promise<{ readonly items: readonly ListItem[]; readonly hasMore: boolean }>;
  readonly search: (query: SearchQuery) => Promise<readonly Hit[]>;
  /** Newest first. */
  readonly history: (layer: string, path: string, limit: number, budgetBytes: number) => Promise<{ readonly versions: readonly Version[]; readonly hasMore: boolean }>;
  /** Notes of a layer after a seq, in seq order, archived ones included, stopping early once the content passes `budgetBytes`. */
  readonly exportPage: (layer: string, since: number | undefined, limit: number, budgetBytes: number) => Promise<{ readonly files: readonly Exported[]; readonly hasMore: boolean }>;
  /** The paths of the live notes of a layer that start with a prefix. */
  readonly livePaths: (layer: string, prefix: string) => Promise<readonly string[]>;
  /** For each of these notes, the link texts that name nothing; notes with none are left out. */
  readonly unresolved: (layer: string, paths: readonly string[]) => Promise<ReadonlyMap<string, readonly string[]>>;
  /** Entries of a layer's index notes, in the order of the index notes' paths and of the entries in each. */
  readonly index: (query: IndexQuery) => Promise<{ readonly entries: readonly IndexRow[]; readonly hasMore: boolean }>;
  /** The paths of the notes that have index entries in a layer. */
  readonly indexedPaths: (layer: string) => Promise<readonly string[]>;
  /** The change feed: events in seq order, only of `layers` (and the topic), which the caller has already checked the client may read. */
  readonly events: (query: EventQuery) => Promise<EventPage>;
  /** Every event after a cursor, of every layer, for the process's own fan-out (never for a client). */
  readonly eventsAfter: (since: number, limit: number) => Promise<readonly NoteEvent[]>;
  /** The newest event of any layer, 0 when there is none. */
  readonly eventHead: () => Promise<number>;
  /** Removes the events made before a time, remembering how far they went; answers how many. */
  readonly pruneEvents: (before: Date) => Promise<number>;
  /**
   * Calls `listener` with each batch of new events, as they are committed, until the returned function is called. The first listener
   * starts the one connection that waits for them (rejecting here when it cannot); it ends with the last.
   */
  readonly watch: (listener: (events: readonly NoteEvent[]) => void) => Promise<() => void>;
  readonly transaction: <T>(work: (tx: WriteTx) => Promise<T>) => Promise<T>;
};

export type Deps = {
  /** The notes config, read on the first call that needs it. */
  readonly config: () => Promise<NotesConfig>;
  readonly store: Store;
  /** Who is calling: the client of the request's token, `stdio` over stdio. */
  readonly client: () => string;
  readonly now: () => Date;
  /**
   * Resolves once the index entries agree with the config and the notes as they
   * are (see `makeCatchUp`); the `index` tool waits for it and never writes.
   */
  readonly caughtUp: () => Promise<void>;
};
