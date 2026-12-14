import type { Change, EventPage, Hit, IndexRow, ListItem, Store, Version, WriteTx } from "../src/app/ports.js";
import { eventMatches, type NoteEvent } from "../src/domain/events.js";
import type { IndexEntry } from "../src/domain/indexing.js";
import { resolveLink, type Candidate } from "../src/domain/links.js";
import { withinBudget } from "../src/domain/budget.js";
import type { NoteRecord } from "../src/domain/note.js";

/** The store in memory: the same answers as the Postgres one, for tests of everything above it. A failed transaction leaves nothing behind. */
export const memoryStore = (): Store & { readonly notes: () => readonly NoteRecord[] } => {
  let notes = new Map<string, NoteRecord>();
  let versions = new Map<string, Version[]>();
  let entries = new Map<string, readonly IndexEntry[]>();
  let seq = 0;
  // The change feed: its lines, how far retention has removed from each layer, and who is waiting for new ones.
  let events: NoteEvent[] = [];
  let eventSeq = 0;
  let floors = new Map<string, number>();
  const listeners = new Set<(events: readonly NoteEvent[]) => void>();
  let fresh: NoteEvent[] = [];
  const key = (layer: string, path: string): string => `${layer}\u0000${path}`;
  const stemOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/u, "");
  const live = (layer: string): NoteRecord[] => [...notes.values()].filter((n) => n.layer === layer && !n.archived);
  const candidatesIn = (layer: string, texts: readonly string[]): Candidate[] =>
    live(layer)
      .filter((n) => texts.includes(stemOf(n.path)) || (n.name !== null && texts.includes(n.name)))
      .map((n) => ({ path: n.path, name: n.name, stem: stemOf(n.path) }));

  const setEntries = (layer: string, path: string, list: readonly IndexEntry[]): void => {
    if (list.length === 0) entries.delete(key(layer, path));
    else entries.set(key(layer, path), list);
  };

  const tx = (): WriteTx => ({
    current: async (layer, path) => notes.get(key(layer, path)),
    candidates: async (layer, texts) => candidatesIn(layer, texts),
    save: async (c: Change) => {
      const before = notes.get(key(c.layer, c.path));
      seq += 1;
      const note: NoteRecord = {
        layer: c.layer,
        path: c.path,
        content: c.content,
        sha256: c.derived.sha256,
        version: c.version,
        seq,
        archived: c.archived,
        createdAt: before?.createdAt ?? c.at.toISOString(),
        updatedAt: c.at.toISOString(),
        updatedBy: c.by,
        name: c.derived.name,
        description: c.derived.description,
        type: c.derived.type,
        frontmatter: c.derived.frontmatter,
        body: c.derived.body,
        links: c.links.map((l) => ({ target: l.target, resolved: l.path })),
      };
      notes.set(key(c.layer, c.path), note);
      if (c.event !== undefined) {
        eventSeq += 1;
        const line: NoteEvent = { seq: eventSeq, layer: c.layer, path: c.path, fromPath: c.event.fromPath, version: c.version, kind: c.event.kind, actor: c.by, at: c.at.toISOString() };
        events.push(line);
        fresh.push(line);
      }
      const history = versions.get(key(c.layer, c.path)) ?? [];
      history.push({ version: c.version, content: c.content, sha256: c.derived.sha256, archived: c.archived, op: c.op, updatedAt: note.updatedAt, updatedBy: c.by });
      versions.set(key(c.layer, c.path), history);
      setEntries(c.layer, c.path, c.indexEntries);
      return note;
    },
    indexEntries: async (layer, path) => entries.get(`${layer}\u0000${path}`) ?? [],
    setIndexEntries: async (layer, path, list) => setEntries(layer, path, list),
    reresolve: async (layer, texts) => {
      const candidates = candidatesIn(layer, texts);
      for (const n of [...notes.values()].filter((x) => x.layer === layer)) {
        if (!n.links.some((l) => texts.includes(l.target))) continue;
        notes.set(key(layer, n.path), { ...n, links: n.links.map((l) => (texts.includes(l.target) ? { target: l.target, resolved: resolveLink(l.target, candidates) } : l)) });
      }
    },
  });

  const words = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w !== "");

  return {
    notes: () => [...notes.values()],
    get: async (layer, path) => notes.get(key(layer, path)),
    list: async (q) => {
      const rows = [...notes.values()]
        .filter((n) => q.layers.includes(n.layer) && (q.type === undefined || n.type === q.type) && (q.prefix === undefined || n.path.startsWith(q.prefix)))
        .filter((n) => (q.since === undefined || n.seq > q.since) && (q.includeArchived || !n.archived))
        .sort((a, b) => a.seq - b.seq);
      const items: ListItem[] = rows.slice(0, q.limit).map((n) => ({
        layer: n.layer,
        path: n.path,
        name: n.name,
        description: n.description,
        type: n.type,
        version: n.version,
        sha256: n.sha256,
        archived: n.archived,
        seq: n.seq,
        bytes: Buffer.byteLength(n.content),
        updatedAt: n.updatedAt,
        updatedBy: n.updatedBy,
      }));
      return { items, hasMore: rows.length > q.limit };
    },
    search: async (q) => {
      const wanted = words(q.query);
      const hits: Hit[] = [...notes.values()]
        .filter((n) => q.layers.includes(n.layer) && !n.archived && (q.type === undefined || n.type === q.type))
        .filter((n) => wanted.every((w) => words(`${n.name ?? ""} ${n.description ?? ""} ${n.body}`).includes(w)))
        .map((n) => ({ layer: n.layer, path: n.path, name: n.name, description: n.description, type: n.type, version: n.version, score: 1, snippet: n.body.slice(0, 60) }));
      return hits.slice(0, q.limit);
    },
    history: async (layer, path, limit, budgetBytes) => {
      const all = [...(versions.get(key(layer, path)) ?? [])].reverse();
      const versionsOut = withinBudget(all.slice(0, limit), (v) => Buffer.byteLength(v.content), budgetBytes);
      return { versions: versionsOut, hasMore: all.length > versionsOut.length };
    },
    exportPage: async (layer, since, limit) => {
      const rows = [...notes.values()].filter((n) => n.layer === layer && (since === undefined || n.seq > since)).sort((a, b) => a.seq - b.seq);
      return { files: rows.slice(0, limit).map((n) => ({ path: n.path, content: n.content, sha256: n.sha256, version: n.version, archived: n.archived, seq: n.seq })), hasMore: rows.length > limit };
    },
    livePaths: async (layer, prefix) => live(layer).filter((n) => n.path.startsWith(prefix)).map((n) => n.path).sort(),
    unresolved: async (layer, paths) =>
      new Map(
        paths.flatMap((p) => {
          const n = notes.get(key(layer, p));
          const open = n === undefined ? [] : n.links.filter((l) => l.resolved === null).map((l) => l.target);
          return open.length === 0 ? [] : [[p, open] as const];
        }),
      ),
    index: async (q) => {
      const rows: IndexRow[] = [...entries]
        .map(([k, list]) => ({ k, list }))
        .filter(({ k }) => k.startsWith(`${q.layer}\u0000`))
        .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0))
        .flatMap(({ k, list }) => list.map((e) => ({ ...e, indexPath: k.slice(k.indexOf("\u0000") + 1) })))
        .filter((e) => (q.indexPath === undefined || e.indexPath === q.indexPath) && (q.target === undefined || e.target === q.target) && (q.section === undefined || e.section === q.section))
        .filter((e) => q.after === undefined || e.indexPath > q.after.indexPath || (e.indexPath === q.after.indexPath && e.position > q.after.position));
      return { entries: rows.slice(0, q.limit), hasMore: rows.length > q.limit };
    },
    indexedPaths: async (layer) => [...entries.keys()].filter((k) => k.startsWith(`${layer}\u0000`)).map((k) => k.slice(k.indexOf("\u0000") + 1)).sort(),
    events: async (q): Promise<EventPage> => {
      const scoped = events.filter((e) => q.layers.includes(e.layer) && eventMatches(e, q));
      const head = scoped.at(-1)?.seq ?? 0;
      const since = q.since === "now" ? head : q.since;
      const rows = q.since === "now" ? [] : scoped.filter((e) => (since === undefined || e.seq > since) && (q.excludeActor === undefined || e.actor !== q.excludeActor));
      const pruned = Math.max(0, ...q.layers.map((l) => floors.get(l) ?? 0));
      return { events: rows.slice(0, q.limit), hasMore: rows.length > q.limit, head, pruned };
    },
    eventsAfter: async (since, limit) => events.filter((e) => e.seq > since).slice(0, limit),
    eventHead: async () => eventSeq,
    pruneEvents: async (before) => {
      const old = events.filter((e) => Date.parse(e.at) < before.getTime());
      for (const e of old) floors.set(e.layer, Math.max(floors.get(e.layer) ?? 0, e.seq));
      events = events.filter((e) => !old.includes(e));
      return old.length;
    },
    watch: async (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    transaction: async (work) => {
      const saved = { notes: new Map(notes), versions: new Map([...versions].map(([k, v]) => [k, [...v]])), entries: new Map(entries), seq, events: [...events], eventSeq };
      fresh = [];
      try {
        const result = await work(tx());
        // Told once the transaction has committed, as the database's notification is.
        if (fresh.length > 0) for (const listener of [...listeners]) listener(fresh);
        return result;
      } catch (thrown) {
        notes = saved.notes;
        versions = saved.versions;
        entries = saved.entries;
        seq = saved.seq;
        events = saved.events;
        eventSeq = saved.eventSeq;
        throw thrown;
      } finally {
        fresh = [];
      }
    },
  };
};
