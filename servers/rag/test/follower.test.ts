/** The follower against a notes server in memory: what each kind of change does, where it resumes, and what a full comparison repairs. */
import { afterEach, describe, expect, it } from "vitest";

import { parseFollowConfig } from "../src/app/follow/config.js";
import { SYSTEM_SCOPE } from "../src/app/systemScope.js";
import { makeFollower } from "../src/app/follow/follower.js";
import type { Deps, Follower } from "../src/app/ports.js";
import { checkHealth } from "../src/app/usecases/health.js";
import { listSources } from "../src/app/usecases/indexing.js";
import { followDeps, fakeNotesServer, sha256, until } from "./followHarness.js";

const URL_OF_FEED = "http://notes.example.com:8525/mcp";
const ROOT = "notes:shared/memory";

const config = (over: Record<string, unknown> = {}) =>
  parseFollowConfig(
    JSON.stringify({
      url: URL_OF_FEED,
      token_file: "/run/secrets/notes-token",
      reconcile_minutes: 60,
      follows: [{ layer: "shared", prefix: "memory/", recursive: false, collection: "memory", description: "Mirror of the shared memory notes", ...over }],
    }),
  );

const running: Follower[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((f) => f.stop()));
});

const setup = (options: { failEmbed?: (texts: readonly string[]) => boolean; config?: ReturnType<typeof config>; repairMs?: number; wrapStore?: (store: Deps["store"]) => Deps["store"]; stableMs?: number; retryMinMs?: number; retryMaxMs?: number } = {}) => {
  const { server, feed } = fakeNotesServer();
  const made = followDeps(options.failEmbed === undefined ? {} : { failEmbed: options.failEmbed });
  const { store } = made;
  const deps: Deps = options.wrapStore === undefined ? made.deps : { ...made.deps, store: options.wrapStore(made.deps.store) };
  const logs: Record<string, unknown>[] = [];
  const cfg = options.config ?? config();
  const make = (): Follower => {
    const follower = makeFollower({ deps, config: cfg, feed, log: (line) => logs.push(line), windowMs: 15, retryMinMs: options.retryMinMs ?? 5, retryMaxMs: options.retryMaxMs ?? 20, repairMs: options.repairMs ?? 40, concurrency: 3, ...(options.stableMs === undefined ? {} : { stableMs: options.stableMs }) });
    running.push(follower);
    return follower;
  };
  const sources = async (): Promise<string[]> => (await store.documents(SYSTEM_SCOPE, "memory", { limit: 1000, offset: 0 })).rows.map((r) => r.source).sort();
  const sha = async (source: string) => (await store.document(SYSTEM_SCOPE, "memory", source))?.sha256;
  const status = (f: Follower) => f.status().follows[0] as NonNullable<ReturnType<Follower["status"]>["follows"][number]>;
  const reconciled = (f: Follower) => until(() => status(f).last_reconcile !== undefined);
  return { server, feed, deps, store, logs, make, sources, sha, status, reconciled, cfg };
};

describe("following a notes server", () => {
  it("indexes a new note and an edit within a moment, removes an archived one, and moves a renamed one", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    // The collection was made, with the description the follow gave.
    expect((await t.store.collections(SYSTEM_SCOPE)).map((c) => [c.name, c.description])).toEqual([["memory", "Mirror of the shared memory notes"]]);

    t.server.put("shared", "memory/a.md", "# Greenhouse\n\nThe greenhouse is watered early in the morning.");
    t.server.put("shared", "memory/b.md", "# Lease\n\nThe tenant pays the rent by the fifth day of each month.");
    await until(async () => (await t.sources()).length === 2);
    expect(await t.sources()).toEqual([`${ROOT}/a.md`, `${ROOT}/b.md`]);

    // An edit: the stored sha256 is the new content's.
    const edited = "# Greenhouse\n\nThe greenhouse is watered at noon.";
    t.server.put("shared", "memory/a.md", edited);
    await until(async () => (await t.sha(`${ROOT}/a.md`)) === (await sha256(edited)));

    // An archive removes the document.
    t.server.archive("shared", "memory/b.md");
    await until(async () => !(await t.sources()).includes(`${ROOT}/b.md`));

    // A rename moves it: the old source goes, the new one holds the content.
    t.server.rename("shared", "memory/a.md", "memory/renamed.md");
    await until(async () => (await t.sources()).join() === `${ROOT}/renamed.md`);
    expect(await t.sha(`${ROOT}/renamed.md`)).toBe(await sha256(edited));
  });

  it("tells health how long after a change it was indexed, and what the feed and the last comparison did", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    const made = new Date(Date.now() - 250);
    t.server.put("shared", "memory/a.md", "# Note\n\nA fact about the garden.", made);
    await until(() => t.status(f).last_indexed !== undefined);
    const s = t.status(f);
    expect(s.last_indexed?.source).toBe(`${ROOT}/a.md`);
    expect(s.last_indexed?.lag_ms).toBeGreaterThanOrEqual(250);
    expect(s.last_indexed?.lag_ms).toBeLessThan(2000);
    await until(() => t.status(f).cursor === t.server.head());
    expect(t.status(f)).toMatchObject({ layer: "shared", prefix: "memory/", collection: "memory", connected: true, cursor: t.server.head(), last_event_at: made.toISOString() });
    expect(t.status(f).last_reconcile).toMatchObject({ notes: 0, indexed: 0, unchanged: 0, removed: 0, failed: 0 });

    const health = (await checkHealth({ ...t.deps, follower: f }, SYSTEM_SCOPE)) as { follow: ReturnType<Follower["status"]>; ok: boolean; problems?: string[] };
    expect(health.follow.url).toBe(URL_OF_FEED);
    expect(health.follow.follows[0]?.last_indexed?.source).toBe(`${ROOT}/a.md`);
    expect(health.problems ?? []).not.toContainEqual(expect.stringMatching(/follow/u));
  });

  it("logs one line for each batch and each comparison", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    t.server.put("shared", "memory/a.md", "# A\n\nfirst fact");
    t.server.put("shared", "memory/b.md", "# B\n\nsecond fact");
    t.server.put("shared", "elsewhere/c.md", "ignored");
    await until(() => t.logs.some((l) => l["event"] === "follow_batch"));
    const batch = t.logs.find((l) => l["event"] === "follow_batch");
    expect(batch).toMatchObject({ layer: "shared", events: 3, notes: 2, ignored: 1, indexed: 2, unchanged: 0, removed: 0, failed: 0 });
    expect(typeof batch?.["lag_ms_max"]).toBe("number");
    expect(t.logs.find((l) => l["event"] === "follow_reconcile")).toMatchObject({ layer: "shared", collection: "memory", failed: 0 });
  });

  it("reads a note once however many times it changed within the window", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    t.server.control.gets.length = 0;
    for (let i = 1; i <= 5; i += 1) t.server.put("shared", "memory/a.md", `# Counter\n\nversion ${i}`);
    await until(async () => (await t.sha(`${ROOT}/a.md`)) === (await sha256("# Counter\n\nversion 5")));
    expect(t.server.control.gets).toEqual(["shared/memory/a.md"]);
  });

  it("passes over a change to a note that is already indexed as it is", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    t.server.put("shared", "memory/a.md", "# A\n\nsame text");
    await until(async () => (await t.sources()).length === 1);
    t.server.put("shared", "memory/a.md", "# A\n\nsame text");
    await until(() => t.logs.filter((l) => l["event"] === "follow_batch").length === 2);
    expect(t.logs.filter((l) => l["event"] === "follow_batch").at(-1)).toMatchObject({ indexed: 0, unchanged: 1 });
  });

  it("moves its cursor past notes no follow covers, without indexing them", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    t.server.put("shared", "elsewhere/x.md", "not ours");
    t.server.put("shared", "memory/sub/y.md", "too deep for a flat follow");
    await until(() => t.status(f).cursor === t.server.head());
    expect(await t.sources()).toEqual([]);
  });

  it("reads a long listing page by page", async () => {
    const t = setup();
    t.server.control.pageSize = 2;
    for (let i = 0; i < 5; i += 1) t.server.putQuietly("shared", `memory/n${i}.md`, `# Note ${i}\n\nfact number ${i}`);
    const f = t.make();
    f.start();
    await until(async () => (await t.sources()).length === 5);
    expect(t.status(f).last_reconcile).toMatchObject({ notes: 5, indexed: 5 });
  });
});

describe("where it resumes", () => {
  it("keeps its cursor, and a restart reads the changes made while it was stopped from there", async () => {
    const t = setup();
    const first = t.make();
    first.start();
    await t.reconciled(first);
    t.server.put("shared", "memory/a.md", "# A\n\nwritten while running");
    await until(async () => (await t.sources()).length === 1);
    await until(() => t.status(first).cursor === t.server.head());
    const kept = t.server.head();
    await first.stop();
    expect(await t.store.followCursor(URL_OF_FEED, "shared")).toBe(kept);

    t.server.put("shared", "memory/b.md", "# B\n\nwritten while stopped");
    t.server.archive("shared", "memory/a.md");
    // The comparison cannot find them: only the cursor can.
    t.server.control.failList = true;
    t.server.control.opened.length = 0;
    const second = t.make();
    second.start();
    await until(async () => (await t.sources()).join() === `${ROOT}/b.md`);
    expect(t.server.control.opened[0]).toBe(kept);
    await until(() => t.status(second).cursor === t.server.head());
    expect(t.status(second).last_reconcile?.error).toMatch(/503/u);
  });

  it("takes the feed's position as its cursor on first start, but only once the comparison has finished", async () => {
    const t = setup();
    t.server.putQuietly("shared", "memory/old.md", "# Old\n\nwritten before the first start");
    let release: () => void = () => undefined;
    t.server.control.listGate = new Promise<void>((resolve) => (release = resolve));
    const f = t.make();
    f.start();
    await until(() => t.status(f).connected);
    t.server.put("shared", "memory/live.md", "# Live\n\nwritten during the first comparison");
    await until(async () => (await t.sources()).includes(`${ROOT}/live.md`));
    await until(() => t.logs.some((l) => l["event"] === "follow_batch"));
    // Not yet: a stop here must repeat the comparison on the next start.
    expect(await t.store.followCursor(URL_OF_FEED, "shared")).toBeUndefined();
    release();
    await t.reconciled(f);
    await until(async () => (await t.store.followCursor(URL_OF_FEED, "shared")) === t.server.head());
    expect(await t.sources()).toEqual([`${ROOT}/live.md`, `${ROOT}/old.md`]);
  });

  it("runs a comparison and continues from the feed's position when its cursor is older than the events kept", async () => {
    const t = setup();
    const first = t.make();
    first.start();
    await t.reconciled(first);
    t.server.put("shared", "memory/a.md", "# A\n\nfirst");
    await until(async () => (await t.sources()).length === 1);
    await until(() => t.status(first).cursor === t.server.head());
    await first.stop();

    t.server.putQuietly("shared", "memory/b.md", "# B\n\nmade while stopped, and no longer in the feed");
    t.server.control.floor = t.server.head() + 1;
    t.server.control.opened.length = 0;
    const second = t.make();
    second.start();
    await until(async () => (await t.sources()).length === 2);
    expect(t.server.control.opened.length).toBeGreaterThanOrEqual(2);
    expect(t.server.control.opened[0]).toBeDefined();
    expect(t.server.control.opened[1]).toBeUndefined();
    expect(t.logs.some((l) => l["event"] === "follow_cursor_gone")).toBe(true);
    await until(async () => (await t.store.followCursor(URL_OF_FEED, "shared")) === t.server.head());
  });

  it("opens the feed again after a drop and after a refusal, with the wait growing, and reads on from its cursor", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    t.server.put("shared", "memory/a.md", "# A\n\nbefore the drop");
    await until(async () => (await t.sources()).length === 1);
    await until(() => t.status(f).cursor === t.server.head());
    t.server.control.failOpen = true;
    t.server.drop();
    await until(() => !t.status(f).connected && t.status(f).last_error !== undefined);
    expect(t.status(f).last_error).toMatch(/notes server cannot be reached.*connection refused/u);
    const health = (await checkHealth({ ...t.deps, follower: f }, SYSTEM_SCOPE)) as { ok: boolean; problems?: string[] };
    expect(health.ok).toBe(false);
    expect(health.problems).toContainEqual(expect.stringMatching(/follow \(shared:memory\/ into memory\): not connected/u));
    t.server.put("shared", "memory/b.md", "# B\n\nwhile the feed was out of reach");
    t.server.control.failOpen = false;
    await until(async () => (await t.sources()).length === 2);
    expect(t.status(f).connected).toBe(true);
    expect(t.status(f).last_error).toBeUndefined();
  });
});

describe("the full comparison", () => {
  it("indexes a note changed without an event, and removes a document whose note is gone", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    t.server.put("shared", "memory/keep.md", "# Keep\n\nstays");
    t.server.put("shared", "memory/gone.md", "# Gone\n\nwill be deleted");
    t.server.put("shared", "memory/edit.md", "# Edit\n\nbefore");
    await until(async () => (await t.sources()).length === 3);
    await until(() => t.status(f).cursor === t.server.head());
    t.server.removeQuietly("shared", "memory/gone.md");
    t.server.putQuietly("shared", "memory/edit.md", "# Edit\n\nafter, with no event");
    t.server.putQuietly("shared", "memory/fresh.md", "# Fresh\n\nnew, with no event");
    // A new connection compares.
    const before = t.status(f).last_reconcile?.at;
    t.server.drop();
    await until(() => t.status(f).last_reconcile?.at !== before && t.status(f).last_reconcile?.indexed === 2);
    expect(await t.sources()).toEqual([`${ROOT}/edit.md`, `${ROOT}/fresh.md`, `${ROOT}/keep.md`]);
    expect(t.status(f).last_reconcile).toMatchObject({ notes: 3, indexed: 2, unchanged: 1, removed: 1, failed: 0 });
    expect(await t.sha(`${ROOT}/edit.md`)).toBe(await sha256("# Edit\n\nafter, with no event"));
  });

  it("removes nothing when the listing fails, and says why", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    t.server.put("shared", "memory/a.md", "# A\n\nfact");
    await until(async () => (await t.sources()).length === 1);
    t.server.removeQuietly("shared", "memory/a.md");
    t.server.control.failList = true;
    const before = t.status(f).last_reconcile?.at;
    t.server.drop();
    await until(() => t.status(f).last_reconcile?.at !== before);
    expect(await t.sources()).toEqual([`${ROOT}/a.md`]);
    expect(t.status(f).last_reconcile?.error).toMatch(/503/u);
    expect(t.status(f).last_error).toMatch(/503/u);
  });

  it("refuses to remove everything when the server lists no note, and says so", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    t.server.put("shared", "memory/a.md", "# A\n\nfact");
    t.server.put("shared", "memory/b.md", "# B\n\nfact");
    await until(async () => (await t.sources()).length === 2);
    t.server.removeQuietly("shared", "memory/a.md");
    t.server.removeQuietly("shared", "memory/b.md");
    const before = t.status(f).last_reconcile?.at;
    t.server.drop();
    await until(() => t.status(f).last_reconcile?.at !== before);
    expect(await t.sources()).toHaveLength(2);
    expect(t.status(f).last_reconcile?.refused_removal).toMatch(/lists no note.*2 documents/u);
    expect(t.status(f).last_reconcile?.removed).toBe(0);
  });

  it("leaves a document alone when its note appears between the listing and the removal", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    t.server.put("shared", "memory/a.md", "# A\n\nfact");
    t.server.put("shared", "memory/b.md", "# B\n\nfact");
    await until(async () => (await t.sources()).length === 2);
    // The listing is missing b (read before it was written, say), though the note is there when asked after.
    const list = t.feed.list;
    t.feed.list = async (layer, options) => {
      const page = await list(layer, options);
      return { ...page, items: page.items.filter((i) => i.path !== "memory/b.md") };
    };
    const before = t.status(f).last_reconcile?.at;
    t.server.drop();
    await until(() => t.status(f).last_reconcile?.at !== before);
    expect(await t.sources()).toHaveLength(2);
    expect(t.status(f).last_reconcile).toMatchObject({ removed: 0, failed: 0 });
  });

  it("leaves the collection's documents outside the follow's prefix alone", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    t.server.put("shared", "memory/a.md", "# A\n\nfact");
    await until(async () => (await t.sources()).length === 1);
    // A document of the same collection that lives elsewhere is not the follow's to remove.
    await t.store.saveDocument(SYSTEM_SCOPE, "memory", { source: "notes:shared/other/file.md", source_kind: "notes", ref: "notes:shared/other/file.md", version: "1", meta: { layer: "shared", path: "other/file.md", modified: "2026-01-01T00:00:00.000Z" }, sha256: "x", size: 1, kind: "markdown", pages: undefined, extraction: "v2 eng" }, []);
    t.server.removeQuietly("shared", "memory/a.md");
    t.server.putQuietly("shared", "memory/b.md", "# B\n\nfact");
    const before = t.status(f).last_reconcile?.at;
    t.server.drop();
    await until(() => t.status(f).last_reconcile?.at !== before);
    expect(await t.sources()).toEqual([`${ROOT}/b.md`, "notes:shared/other/file.md"]);
  });
});

describe("when indexing fails", () => {
  it("tries a note again within the batch, and loses nothing when the embedding service comes back", async () => {
    let calls = 0;
    const t = setup({ failEmbed: () => (calls += 1) <= 2 });
    const f = t.make();
    f.start();
    await t.reconciled(f);
    t.server.put("shared", "memory/a.md", "# A\n\nfact that is embedded after a few failures");
    await until(async () => (await t.sources()).length === 1);
    expect(t.logs.filter((l) => l["event"] === "follow_batch").at(-1)).toMatchObject({ indexed: 1, failed: 0 });
  });

  it("moves its cursor past a note it could not index, and the next comparison indexes it", async () => {
    let down = true;
    const t = setup({ failEmbed: () => down });
    // Creating the collection embeds a word; it must not be what fails here.
    const f = t.make();
    f.start();
    await t.reconciled(f).catch(() => undefined);
    down = false;
    await until(async () => (await t.store.collectionInfos(SYSTEM_SCOPE)).length === 1);
    down = true;
    t.server.put("shared", "memory/a.md", "# A\n\nfact the provider refused");
    await until(() => t.logs.some((l) => l["event"] === "follow_batch" && (l["failed"] as number) > 0));
    expect(await t.sources()).toEqual([]);
    expect(t.status(f).last_error).toMatch(/memory\/a\.md|\/data\/notes\/memory\/a\.md.*embedding service is down/u);
    await until(() => t.status(f).cursor === t.server.head());
    down = false;
    // No event is left to read: the repair is the comparison.
    await until(async () => (await t.sources()).length === 1, 6000);
    await until(() => t.status(f).last_error === undefined);
  });

  it("does not hold up a batch for a notes server that cannot be read: it fails the notes and reports them", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    t.server.control.failGet = true;
    t.server.put("shared", "memory/a.md", "# A\n\nfact");
    await until(() => t.logs.some((l) => l["event"] === "follow_batch" && (l["failed"] as number) === 1));
    expect(t.status(f).last_error).toMatch(/503/u);
    t.server.control.failGet = false;
    await until(async () => (await t.sources()).length === 1, 6000);
  });
});

describe("the first comparison", () => {
  it("is run again when the feed's position is learned again during it, and the cursor waits for that one", async () => {
    const t = setup();
    t.server.putQuietly("shared", "memory/old.md", "# Old\n\nwritten before the first start");
    let release: () => void = () => undefined;
    t.server.control.listGate = new Promise<void>((resolve) => (release = resolve));
    const f = t.make();
    f.start();
    await until(() => t.server.control.lists === 1);
    // The connection drops and comes back with no cursor while the listing is out; a note is written in the gap, and no event is replayed for it.
    t.server.putQuietly("shared", "memory/gap.md", "# Gap\n\nwritten while the connection was down");
    t.server.drop();
    await until(() => t.server.control.opened.length === 2 && t.status(f).connected);
    expect(await t.store.followCursor(URL_OF_FEED, "shared")).toBeUndefined();
    release();
    // The first listing was read before the gap; the cursor is kept only after one read after it.
    await until(async () => (await t.store.followCursor(URL_OF_FEED, "shared")) === t.server.head());
    expect(await t.sources()).toEqual([`${ROOT}/gap.md`, `${ROOT}/old.md`]);
    expect(t.server.control.lists).toBeGreaterThanOrEqual(2);
  });

  it("keeps the cursor though some notes could not be indexed, and gives up after a run of failures instead of trying every note", async () => {
    let calls = 0;
    let down = false;
    const t = setup({ failEmbed: () => down && (calls += 1) > 0, repairMs: 60_000 });
    for (let i = 0; i < 30; i += 1) t.server.putQuietly("shared", `memory/n${i}.md`, `# Note ${i}\n\nfact number ${i}`);
    const f = t.make();
    // The collection is made while the provider answers; then it goes down for the notes.
    await t.deps.store.ensureSchema(64);
    down = true;
    f.start();
    await t.reconciled(f);
    const reconcile = t.status(f).last_reconcile;
    expect(reconcile?.stopped_early).toMatch(/stopped after \d+ failures in a row/u);
    expect(reconcile?.failed).toBeGreaterThanOrEqual(30);
    // Five in a row, and at most as many more as were in flight.
    expect(calls).toBeLessThanOrEqual(5 + 4);
    expect(await t.sources()).toEqual([]);
    await until(async () => (await t.store.followCursor(URL_OF_FEED, "shared")) === t.server.head());
    // Once the provider is back, the repair is what indexes them.
    down = false;
    t.server.control.listGate = undefined;
  });
});

describe("what health says of failing notes", () => {
  const two = () =>
    parseFollowConfig(
      JSON.stringify({
        url: URL_OF_FEED,
        token_file: "/run/secrets/notes-token",
        follows: [
          { layer: "shared", prefix: "memory/", recursive: false, collection: "memory" },
          { layer: "shared", prefix: "other/", recursive: false, collection: "other" },
        ],
      }),
    );

  it("keeps one follow's failures when another's batch is clean, and says indexing is failing after several in a row", async () => {
    const t = setup({ config: two(), failEmbed: (texts) => texts.some((x) => x.includes("poison")), repairMs: 60_000 });
    const f = t.make();
    f.start();
    await until(() => f.status().follows.every((s) => s.last_reconcile !== undefined));
    const first = () => f.status().follows[0];
    const second = () => f.status().follows[1];
    t.server.put("shared", "memory/p1.md", "# One\n\npoison");
    await until(() => first()?.last_error !== undefined);
    expect(first()?.last_error).toMatch(/p1\.md.*embedding service is down/u);
    expect(first()?.indexing_failing).toBeUndefined();

    // A clean batch for the other follow does not clear it, nor does a clean one for this follow's other note.
    t.server.put("shared", "other/fine.md", "# Fine\n\nall well");
    await until(() => second()?.last_indexed !== undefined);
    expect(second()?.last_error).toBeUndefined();
    expect(first()?.last_error).toMatch(/p1\.md/u);
    t.server.put("shared", "memory/good.md", "# Good\n\nall well");
    await until(() => first()?.last_indexed !== undefined);
    expect(first()?.last_error).toMatch(/p1\.md/u);

    // Several notes failing one after another is more than a blip.
    t.server.put("shared", "memory/p2.md", "# Two\n\npoison");
    await until(() => (first()?.last_error ?? "").includes("and 1 more"));
    t.server.put("shared", "memory/p3.md", "# Three\n\npoison");
    await until(() => first()?.indexing_failing === true);
    const health = (await checkHealth({ ...t.deps, follower: f }, SYSTEM_SCOPE)) as { ok: boolean; problems?: string[] };
    expect(health.ok).toBe(false);
    expect(health.problems).toContainEqual(expect.stringMatching(/follow \(shared:memory\/ into memory\): indexing is failing: .*poison|follow .*indexing is failing/u));
    expect(second()?.indexing_failing).toBeUndefined();

    // Fixing the notes resolves them one by one, and health is ok again.
    for (const p of ["p1", "p2", "p3"]) t.server.put("shared", `memory/${p}.md`, `# ${p}\n\nfixed`);
    await until(() => first()?.last_error === undefined && first()?.indexing_failing === undefined);
    expect(((await checkHealth({ ...t.deps, follower: f }, SYSTEM_SCOPE)) as { problems?: string[] }).problems ?? []).not.toContainEqual(expect.stringMatching(/follow/u));
  });
});

describe("the feed refusing a cursor", () => {
  it("waits, and does not hammer the server, when the cursor cannot be cleared", async () => {
    let refusals = 3;
    const t = setup({ wrapStore: (store) => ({ ...store, clearFollowCursor: async (feed, layer) => (refusals-- > 0 ? Promise.reject(new Error("the database is busy")) : store.clearFollowCursor(feed, layer)) }), retryMinMs: 20, retryMaxMs: 80 });
    const first = t.make();
    first.start();
    await t.reconciled(first);
    t.server.put("shared", "memory/a.md", "# A\n\nfirst");
    await until(async () => (await t.sources()).length === 1);
    await until(() => t.status(first).cursor === t.server.head());
    await first.stop();
    t.server.putQuietly("shared", "memory/b.md", "# B\n\nmade while stopped");
    t.server.control.floor = t.server.head() + 1;
    t.server.control.opened.length = 0;
    t.server.control.openedAt.length = 0;
    const second = t.make();
    second.start();
    await until(async () => (await t.sources()).length === 2, 6000);
    const gaps = t.server.control.openedAt.slice(1).map((at, i) => at - (t.server.control.openedAt[i] ?? 0));
    // Three refusals: 20 + 40 + 80 ms of waiting at least, so no more than a handful of requests in that time.
    expect(t.server.control.openedAt.length).toBeLessThanOrEqual(8);
    expect(gaps.slice(0, 3).every((gap) => gap >= 15)).toBe(true);
  });
});

describe("a server that keeps ending its streams", () => {
  it("is reconnected to after longer and longer waits, as each connection starts a full comparison", async () => {
    const t = setup({ retryMinMs: 25, retryMaxMs: 400, stableMs: 60_000 });
    const f = t.make();
    f.start();
    await t.reconciled(f);
    const at = (): number[] => t.server.control.openedAt;
    for (let n = 1; n <= 5; n += 1) {
      await until(() => at().length === n && t.status(f).connected);
      t.server.drop();
    }
    await until(() => at().length === 6);
    const gaps = at().slice(1).map((time, i) => time - (at()[i] ?? 0));
    // 25, 50, 100, 200, 400 ms of waiting: each wait longer than the one before it, up to the ceiling.
    expect(gaps[0]).toBeGreaterThanOrEqual(20);
    expect(gaps[3]).toBeGreaterThanOrEqual(190);
    expect(gaps[4]).toBeGreaterThanOrEqual(390);
  });
});

describe("how a document was read", () => {
  it("indexes a note again when the document was stored read another way, though its text is the same", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    t.server.put("shared", "memory/a.md", "# A\n\nthe text does not change");
    await until(async () => (await t.sources()).length === 1);
    const stored = await t.store.document(SYSTEM_SCOPE, "memory", `${ROOT}/a.md`);
    expect(stored?.extraction).toBe("v2 eng");
    // As a document written by an older pipeline would be: the same bytes, another key.
    await t.store.saveDocument(SYSTEM_SCOPE, "memory", { source: `${ROOT}/a.md`, source_kind: "notes", ref: `${ROOT}/a.md`, version: stored?.version ?? "", meta: stored?.meta ?? {}, sha256: stored?.sha256 ?? "", size: stored?.size ?? 0, kind: "markdown", pages: undefined, extraction: "v1 eng" }, []);
    expect((await t.store.document(SYSTEM_SCOPE, "memory", `${ROOT}/a.md`))?.extraction).toBe("v1 eng");
    t.server.drop();
    await until(async () => (await t.store.document(SYSTEM_SCOPE, "memory", `${ROOT}/a.md`))?.extraction === "v2 eng");
    expect(((await t.store.document(SYSTEM_SCOPE, "memory", `${ROOT}/a.md`))?.chunks ?? 0)).toBeGreaterThan(0);
  });
});

describe("the tools", () => {
  it("shows what was indexed through list_sources like any other documents", async () => {
    const t = setup();
    const f = t.make();
    f.start();
    await t.reconciled(f);
    t.server.put("shared", "memory/a.md", "# A\n\nfact");
    await until(async () => (await t.sources()).length === 1);
    const deps: Deps = { ...t.deps, follower: f };
    const listed = await listSources(deps, SYSTEM_SCOPE, { collection: "memory", prefix: ROOT, limit: 10, offset: 0 });
    expect(listed.sources.map((s) => s.source)).toEqual([`${ROOT}/a.md`]);
  });
});
