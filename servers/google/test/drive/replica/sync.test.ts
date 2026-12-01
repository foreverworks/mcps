import { existsSync } from "node:fs";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DOCUMENT_MIME, PRESENTATION_MIME, SPREADSHEET_MIME } from "../../../src/drive/domain/entries.js";
import type { ReplicaConfig } from "../../../src/drive/replica/config.js";
import { excludedPaths } from "../../../src/drive/replica/config.js";
import { openReplica } from "../../../src/drive/replica/reader.js";
import type { Manifest, ManifestEntry, Status } from "../../../src/drive/replica/store.js";
import { objectPath, sha256Of } from "../../../src/drive/replica/store.js";
import { collectGarbage } from "../../../src/drive/replica/sync/gc.js";
import { runReplicaCommand } from "../../../src/drive/replica/sync/cli.js";
import { DRAWING_MIME } from "../../../src/drive/replica/sync/plan.js";
import { makeSync } from "../../../src/drive/replica/sync/runner.js";
import { type FakeDrive, makeFakeDrive, ROOT } from "./fakeDrive.js";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

let root: string;
let fake: FakeDrive;
let today: Date;

const config = (overrides: Partial<ReplicaConfig> = {}): ReplicaConfig => ({
  root,
  stateDir: join(root, ".sync"),
  intervalSeconds: 60,
  exclude: [],
  maxFileBytes: 1000,
  snapshotDays: 30,
  concurrency: 2,
  staleSeconds: 600,
  packMaxBytes: 10_000,
  ...overrides,
});

const syncWith = (overrides: Partial<ReplicaConfig> = {}) => makeSync({ drive: fake.drive, config: config(overrides), now: () => today });

const manifest = async (): Promise<Manifest> => JSON.parse(await readFile(join(root, "manifest.json"), "utf8")) as Manifest;
const status = async (): Promise<Status> => JSON.parse(await readFile(join(root, "status.json"), "utf8")) as Status;
const entry = async (id: string): Promise<ManifestEntry | undefined> => (await manifest()).entries.find((e) => e.id === id);
const textOf = async (e: ManifestEntry | undefined): Promise<string | null> => (e?.text ? readFile(join(root, "text", e.text.sha256.slice(0, 2), e.text.sha256), "utf8") : null);
const objectCount = async (): Promise<number> => {
  let n = 0;
  for (const shard of await readdir(join(root, "objects"))) n += (await readdir(join(root, "objects", shard))).length;
  return n;
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "replica-sync-"));
  fake = makeFakeDrive();
  today = new Date("2030-03-10T12:00:00Z");
});

afterEach(async () => {
  await chmod(root, 0o700).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

describe("the first pull", () => {
  it("copies My Drive's files, verified, with their paths and text, and skips what is outside My Drive", async () => {
    fake.folder("f-projects", "Projects");
    fake.folder("f-alpha", "Alpha", ["f-projects"]);
    fake.file("a-notes", "notes.txt", "alpha launch notes", ["f-alpha"]);
    fake.file("a-photo", "photo.bin", new Uint8Array([0, 1, 2, 3, 0, 255]), ["f-alpha"], "application/octet-stream");
    fake.sharedWithMe("x-shared", "theirs.txt", "not ours");

    const result = await syncWith().cycle();

    expect(result.ok).toBe(true);
    const notes = await entry("a-notes");
    expect(notes).toMatchObject({ path: "Projects/Alpha/notes.txt", state: "ok", parents: ["f-alpha"], size: 18 });
    expect(notes?.object?.sha256).toBe(sha256Of("alpha launch notes"));
    expect(notes?.sha256).toBe(notes?.object?.sha256);
    expect(await readFile(objectPath(root, notes?.object?.sha256 ?? ""), "utf8")).toBe("alpha launch notes");
    expect(await textOf(notes)).toBe("alpha launch notes");
    expect((await entry("a-photo"))?.text).toBeNull();
    expect(await entry("f-alpha")).toMatchObject({ folder: true, state: "ok", path: "Projects/Alpha" });
    expect(await entry("x-shared")).toBeUndefined();
    expect((await status()).phase).toBe("steady");
    expect((await status()).counts).toMatchObject({ files: 2, folders: 2, ok: 2, pending: 0 });
  });

  it("stores a file held twice once", async () => {
    fake.file("one", "a.txt", "same bytes");
    fake.file("two", "b.txt", "same bytes");
    await syncWith().cycle();
    expect((await entry("one"))?.object).toEqual((await entry("two"))?.object);
    expect(await objectCount()).toBe(1);
  });

  it("takes the cursor before the listing, so a change made during it is not lost", async () => {
    fake.file("early", "early.txt", "v1");
    const run = syncWith();
    await run.cycle();
    fake.file("early", "early.txt", "v2");
    await run.cycle();
    expect(await textOf(await entry("early"))).toBe("v2");
  });
});

describe("changes", () => {
  it("follows an edit with a new object, and a rename or a move with no download at all", async () => {
    fake.folder("f-a", "A");
    fake.folder("f-b", "B");
    fake.file("doc", "draft.txt", "first", ["f-a"]);
    const run = syncWith();
    await run.cycle();

    fake.file("doc", "draft.txt", "second", ["f-a"]);
    await run.cycle();
    expect(await textOf(await entry("doc"))).toBe("second");
    expect(fake.calls.downloads).toEqual(["doc", "doc"]);

    fake.rename("doc", "final.txt");
    fake.move("doc", ["f-b"]);
    fake.rename("f-b", "Bee");
    await run.cycle();
    expect(await entry("doc")).toMatchObject({ path: "Bee/final.txt", state: "ok", parents: ["f-b"] });
    expect(fake.calls.downloads).toHaveLength(2);
  });

  it("drops a trashed or deleted file and a removed folder's subtree", async () => {
    fake.folder("f-old", "Old");
    fake.file("inside", "in.txt", "x", ["f-old"]);
    fake.file("loose", "loose.txt", "y");
    const run = syncWith();
    await run.cycle();
    fake.remove("loose");
    fake.remove("f-old");
    await run.cycle();
    expect(await entry("loose")).toBeUndefined();
    expect(await entry("f-old")).toBeUndefined();
    // Drive reports the folder gone; the child that pointed at it no longer reaches My Drive.
    expect(await entry("inside")).toBeUndefined();
  });

  it("keeps an excluded subtree as metadata, and fetches content again when a file moves out", async () => {
    fake.folder("f-keep", "Keep");
    fake.folder("f-archive", "Archive");
    fake.folder("f-nightly", "Nightly", ["f-archive"]);
    fake.file("dump", "dump.sql", "rows", ["f-nightly"]);
    fake.file("plan", "plan.txt", "the plan", ["f-keep"]);
    const run = syncWith({ exclude: excludedPaths("Archive") });
    await run.cycle();
    expect(await entry("dump")).toMatchObject({ state: "excluded", object: null, path: "Archive/Nightly/dump.sql" });
    expect(fake.calls.downloads).toEqual(["plan"]);

    fake.move("plan", ["f-nightly"]);
    await run.cycle();
    expect(await entry("plan")).toMatchObject({ state: "excluded", object: null });

    fake.move("plan", ["f-keep"]);
    fake.move("f-nightly", ["f-keep"]);
    await run.cycle();
    expect(await entry("plan")).toMatchObject({ state: "ok", path: "Keep/plan.txt" });
    expect(await entry("dump")).toMatchObject({ state: "ok", path: "Keep/Nightly/dump.sql" });
    expect(await textOf(await entry("dump"))).toBe("rows");
  });

  it("brings content back from the store, not from Drive, when another file holds the same bytes", async () => {
    fake.folder("f-x", "Excluded");
    fake.file("a", "a.txt", "kept bytes");
    fake.file("b", "b.txt", "kept bytes", ["f-x"]);
    const run = syncWith({ exclude: [["Excluded"]] });
    await run.cycle();
    fake.move("b", [ROOT]);
    await run.cycle();
    expect(await entry("b")).toMatchObject({ state: "ok" });
    expect(fake.calls.downloads).toEqual(["a"]);
  });

  it("writes status.json on a cycle with no change", async () => {
    fake.file("a", "a.txt", "x");
    const run = syncWith();
    await run.cycle();
    const first = await status();
    today = new Date(today.getTime() + 60_000);
    await run.cycle();
    const second = await status();
    expect(second.lastCycleAt).not.toBe(first.lastCycleAt);
    expect(second.syncedAt).toBe(today.toISOString());
    expect(second.ok).toBe(true);
  });

  it("lists everything again when the cursor is refused, and downloads nothing it already holds", async () => {
    fake.file("a", "a.txt", "alpha");
    fake.file("b", "b.txt", "beta");
    const run = syncWith();
    await run.cycle();
    const listsBefore = fake.calls.lists;
    fake.refuseCursorOnce();
    fake.file("c", "c.txt", "gamma");
    const result = await run.cycle();
    expect(result.ok).toBe(true);
    expect(fake.calls.lists).toBeGreaterThan(listsBefore);
    expect(fake.calls.downloads.sort()).toEqual(["a", "b", "c"]);
    expect(await textOf(await entry("c"))).toBe("gamma");
  });

  it("reports a failed changes read in status.json and keeps the last syncedAt", async () => {
    fake.file("a", "a.txt", "x");
    const run = syncWith();
    await run.cycle();
    const synced = (await status()).syncedAt;
    fake.failChanges("backend down");
    today = new Date(today.getTime() + 60_000);
    const result = await run.cycle();
    expect(result.ok).toBe(false);
    const after = await status();
    expect(after).toMatchObject({ ok: false, syncedAt: synced });
    expect(after.error?.message).toContain("backend down");
    expect(await entry("a")).toMatchObject({ state: "ok" });
  });
});

describe("what is not copied", () => {
  it("keeps a file over the size limit as metadata only", async () => {
    fake.file("big", "big.bin", "x".repeat(2000), [ROOT], "application/octet-stream");
    await syncWith({ maxFileBytes: 1000 }).cycle();
    expect(await entry("big")).toMatchObject({ state: "too_large", object: null, size: 2000, md5: expect.any(String) });
    expect(fake.calls.downloads).toEqual([]);
  });

  it("rejects a download whose bytes do not match Drive's checksum, and fetches it again later", async () => {
    fake.file("a", "a.txt", "the real bytes");
    fake.corruptNext("a", "the fake bytes");
    const run = syncWith();
    const first = await run.cycle();
    expect(first.ok).toBe(false);
    expect(await entry("a")).toMatchObject({ state: "pending", object: null });
    expect((await entry("a"))?.reason).toContain("rejected");
    expect(await objectCount()).toBe(0);
    expect((await status()).pending).toBe(1);

    // Backed off: not tried again within the minute.
    await run.cycle();
    expect(fake.calls.downloads).toEqual(["a"]);
    today = new Date(today.getTime() + 120_000);
    const later = await run.cycle();
    expect(later.ok).toBe(true);
    expect(await textOf(await entry("a"))).toBe("the real bytes");
  });

  it("checks against MD5 when Drive gives no SHA-256", async () => {
    fake.file("a", "a.txt", "md5 only", [ROOT], "text/plain", { sha256: null });
    fake.corruptNext("a", "md5 only?");
    await syncWith().cycle();
    expect((await entry("a"))?.reason).toContain("bytes arrived");
  });
});

describe("Google files", () => {
  it("exports Docs as docx and Markdown, Sheets as xlsx, Slides as pptx, Drawings as svg", async () => {
    fake.native("doc", "Plan", DOCUMENT_MIME, { [DOCX]: "docx-bytes", "text/markdown": "# Plan\n\nship it" });
    fake.native("sheet", "Budget", SPREADSHEET_MIME, { [XLSX]: "xlsx-bytes" });
    fake.native("deck", "Pitch", PRESENTATION_MIME, { [PPTX]: "pptx-bytes" });
    fake.native("draw", "Sketch", DRAWING_MIME, { "image/svg+xml": "<svg><text>box</text></svg>" });
    fake.native("form", "Survey", "application/vnd.google-apps.form", {});
    await syncWith().cycle();

    const doc = await entry("doc");
    expect(doc).toMatchObject({ state: "ok", exportFormat: "docx", size: null, md5: null });
    expect(doc?.object?.sha256).toBe(sha256Of("docx-bytes"));
    expect(doc?.extras).toEqual([{ format: "md", sha256: sha256Of("# Plan\n\nship it"), bytes: 15 }]);
    expect(await textOf(doc)).toBe("# Plan\n\nship it");
    expect(await entry("sheet")).toMatchObject({ state: "ok", exportFormat: "xlsx" });
    expect(await entry("deck")).toMatchObject({ state: "ok", exportFormat: "pptx" });
    expect(await entry("draw")).toMatchObject({ state: "ok", exportFormat: "svg" });
    expect(await entry("form")).toMatchObject({ state: "export_failed" });
  });

  it("records an export over Google's limit as export_failed and does not retry it until the file changes", async () => {
    fake.native("sheet", "Huge", SPREADSHEET_MIME, { [XLSX]: "too_large" });
    const run = syncWith();
    const first = await run.cycle();
    expect(first.ok).toBe(true);
    expect(await entry("sheet")).toMatchObject({ state: "export_failed", exportFormat: "xlsx" });
    expect((await entry("sheet"))?.reason).toContain("10 MB");
    await run.cycle();
    expect(fake.calls.exports).toHaveLength(1);
    fake.native("sheet", "Huge", SPREADSHEET_MIME, { [XLSX]: "smaller now" });
    await run.cycle();
    expect(await entry("sheet")).toMatchObject({ state: "ok" });
  });

  it("keeps a Doc whose Markdown export Drive refuses, without the Markdown", async () => {
    fake.native("doc", "Long", DOCUMENT_MIME, { [DOCX]: "docx-bytes", "text/markdown": "too_large" });
    const result = await syncWith().cycle();
    expect(result.ok).toBe(true);
    expect(await entry("doc")).toMatchObject({ state: "ok", exportFormat: "docx", extras: [] });
  });

  it("exports a Google file again only when it was modified", async () => {
    fake.native("doc", "Plan", DOCUMENT_MIME, { [DOCX]: "v1", "text/markdown": "v1" });
    const run = syncWith();
    await run.cycle();
    fake.rename("doc", "Plan (final)");
    await run.cycle();
    expect(fake.calls.exports).toHaveLength(2);
    fake.native("doc", "Plan (final)", DOCUMENT_MIME, { [DOCX]: "v2", "text/markdown": "v2" });
    await run.cycle();
    expect(fake.calls.exports).toHaveLength(4);
    expect(await textOf(await entry("doc"))).toBe("v2");
  });
});

describe("what Drive refuses", () => {
  it("treats a quota, an auth failure or a stray 400 on an export as a failure to retry, not a verdict on the file", async () => {
    fake.native("a", "A", DOCUMENT_MIME, { [DOCX]: "docx-a", "text/markdown": "# a" });
    fake.native("b", "B", SPREADSHEET_MIME, { [XLSX]: "xlsx-b" });
    fake.native("c", "C", PRESENTATION_MIME, { [PPTX]: "pptx-c" });
    fake.refuseExport("a", 403, "dailyLimitExceeded");
    fake.refuseExport("b", 401);
    fake.refuseExport("c", 400, "badRequest");
    const run = syncWith();
    const first = await run.cycle();
    expect(first.ok).toBe(false);
    for (const id of ["a", "b", "c"]) expect(await entry(id)).toMatchObject({ state: "pending", object: null });
    expect((await status()).pending).toBe(3);
    expect((await status()).ok).toBe(false);

    for (const id of ["a", "b", "c"]) fake.allowExport(id);
    today = new Date(today.getTime() + 120_000);
    const later = await run.cycle();
    expect(later.ok).toBe(true);
    for (const id of ["a", "b", "c"]) expect(await entry(id)).toMatchObject({ state: "ok" });
  });

  it("records an export Drive will never do (cannotExportFile, fileNotExportable, 404) as export_failed", async () => {
    fake.native("a", "A", DOCUMENT_MIME, { [DOCX]: "x" });
    fake.native("b", "B", SPREADSHEET_MIME, { [XLSX]: "x" });
    fake.native("c", "C", PRESENTATION_MIME, { [PPTX]: "x" });
    fake.refuseExport("a", 403, "cannotExportFile");
    fake.refuseExport("b", 403, "fileNotExportable");
    fake.refuseExport("c", 404, "notFound");
    const result = await syncWith().cycle();
    expect(result.ok).toBe(true);
    for (const id of ["a", "b", "c"]) expect(await entry(id)).toMatchObject({ state: "export_failed" });
  });

  it("records a download Drive will never allow as export_failed, settles, and tries again only when the file changes", async () => {
    fake.file("locked", "locked.bin", "abusive bytes", [ROOT], "application/octet-stream");
    fake.file("gone", "gone.bin", "vanished bytes", [ROOT], "application/octet-stream");
    fake.refuseDownload("locked", 403, "cannotDownloadFile");
    fake.refuseDownload("gone", 404, "notFound");
    const run = syncWith();
    const first = await run.cycle();
    expect(first.ok).toBe(true);
    expect(await entry("locked")).toMatchObject({ state: "export_failed", object: null });
    expect((await entry("locked"))?.reason).toContain("Drive refused the download (403 cannotDownloadFile); read it live");
    expect(await entry("gone")).toMatchObject({ state: "export_failed" });
    expect(await status()).toMatchObject({ ok: true, phase: "steady", pending: 0 });

    today = new Date(today.getTime() + 120_000);
    await run.cycle();
    expect(fake.calls.downloads).toEqual(["locked", "gone"]);
    expect(await entry("locked")).toMatchObject({ state: "export_failed" });

    // The file is edited (a new modification time): Drive is asked again, and now says yes.
    fake.allowDownload("locked");
    fake.file("locked", "locked.bin", "abusive bytes", [ROOT], "application/octet-stream");
    await run.cycle();
    expect(fake.calls.downloads).toEqual(["locked", "gone", "locked"]);
    expect(await entry("locked")).toMatchObject({ state: "ok" });
  });

  it("keeps a download that fails for another reason pending, to be retried", async () => {
    fake.file("a", "a.bin", "bytes", [ROOT], "application/octet-stream");
    fake.refuseDownload("a", 403, "rateLimitExceeded");
    const run = syncWith();
    expect((await run.cycle()).ok).toBe(false);
    expect(await entry("a")).toMatchObject({ state: "pending" });
    fake.allowDownload("a");
    today = new Date(today.getTime() + 120_000);
    expect((await run.cycle()).ok).toBe(true);
    expect(await entry("a")).toMatchObject({ state: "ok" });
  });
});

describe("the state directory", () => {
  it("can be on another filesystem than the replica, and leaves no temp files in it", async () => {
    const elsewhere = await mkdtemp(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "replica-state-"));
    try {
      fake.file("a", "a.txt", "x");
      const result = await syncWith({ stateDir: join(elsewhere, "state") }).cycle();
      expect(result.ok).toBe(true);
      expect(await readdir(join(elsewhere, "state"))).toEqual(["state.json"]);
      expect(await entry("a")).toMatchObject({ state: "ok" });
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it("starts again from nothing when state.json is corrupt, without downloading what it holds", async () => {
    fake.file("a", "a.txt", "alpha");
    await syncWith().cycle();
    await writeFile(join(root, ".sync", "state.json"), "{ not json");
    const lines: string[] = [];
    const run = makeSync({ drive: fake.drive, config: config(), now: () => today, log: (line) => lines.push(line) });
    const result = await run.cycle();
    expect(result.ok).toBe(true);
    expect(lines.some((line) => line.includes("state.json could not be read"))).toBe(true);
    expect(fake.calls.downloads).toEqual(["a"]);
    expect(JSON.parse(await readFile(join(root, ".sync", "state.json"), "utf8"))).toMatchObject({ version: 1 });
  });

  it("plans from Drive alone when manifest.json is corrupt", async () => {
    fake.file("a", "a.txt", "alpha");
    await syncWith().cycle();
    await writeFile(join(root, "manifest.json"), "garbage");
    const lines: string[] = [];
    const run = makeSync({ drive: fake.drive, config: config(), now: () => today, log: (line) => lines.push(line) });
    const result = await run.cycle();
    expect(result.ok).toBe(true);
    expect(lines.some((line) => line.includes("manifest could not be read"))).toBe(true);
    expect(await textOf(await entry("a"))).toBe("alpha");
    expect((await status()).ok).toBe(true);
  });
});

describe("a day's relisting", () => {
  it("lists everything again on a new day and restores an item the feed never reported, downloading nothing", async () => {
    fake.file("a", "a.txt", "shared bytes");
    const run = syncWith();
    await run.cycle();
    fake.unreported(() => fake.file("ghost", "ghost.txt", "shared bytes"));
    today = new Date(today.getTime() + 60_000);
    await run.cycle();
    expect(await entry("ghost")).toBeUndefined();
    const listsBefore = fake.calls.lists;

    today = new Date("2030-03-11T00:30:00Z");
    const result = await run.cycle();
    expect(result.ok).toBe(true);
    expect(fake.calls.lists).toBeGreaterThan(listsBefore);
    expect(await entry("ghost")).toMatchObject({ state: "ok", path: "ghost.txt" });
    expect(fake.calls.downloads).toEqual(["a"]);

    // The same day again reads the feed, not the listing.
    const listsAfter = fake.calls.lists;
    today = new Date("2030-03-11T01:30:00Z");
    await run.cycle();
    expect(fake.calls.lists).toBe(listsAfter);
  });
});

describe("snapshots and retention", () => {
  it("keeps a daily manifest, and an object while any kept manifest refers to it", async () => {
    fake.file("a", "a.txt", "monday");
    const run = syncWith({ snapshotDays: 2 });
    await run.cycle();
    const monday = (await entry("a"))?.object?.sha256 ?? "";

    today = new Date("2030-03-11T12:00:00Z");
    fake.file("a", "a.txt", "tuesday");
    await run.cycle();
    const replica = openReplica(root, { staleSeconds: 600, now: () => today });
    expect(await replica.text((await replica.asOf("2030-03-10")).byId.get("a") as ManifestEntry)).toBe("monday");
    expect(await replica.text((await replica.asOf("2030-03-11")).byId.get("a") as ManifestEntry)).toBe("tuesday");
    expect(await stat(objectPath(root, monday))).toBeTruthy();

    today = new Date("2030-03-12T12:00:00Z");
    await run.cycle();
    // 2030-03-10 is now outside the two kept days: its snapshot and the object only it held are gone.
    expect((await readdir(join(root, "snapshots"))).sort()).toEqual(["2030-03-11.json.gz", "2030-03-12.json.gz"]);
    await expect(stat(objectPath(root, monday))).rejects.toThrow();
    expect(await textOf(await entry("a"))).toBe("tuesday");
  });

  it("sweeps nothing while a kept snapshot cannot be read, but still removes snapshots past retention", async () => {
    fake.file("a", "a.txt", "day nine");
    const run = syncWith();
    today = new Date("2030-03-09T12:00:00Z");
    await run.cycle();
    const nine = (await entry("a"))?.object?.sha256 ?? "";
    today = new Date("2030-03-10T12:00:00Z");
    fake.file("a", "a.txt", "day ten");
    await run.cycle();
    const ten = (await entry("a"))?.object?.sha256 ?? "";
    today = new Date("2030-03-11T12:00:00Z");
    fake.file("a", "a.txt", "day eleven");
    await run.cycle();
    const eleven = await entry("a");

    // Day ten is kept and unreadable: what only it held (day ten's bytes) must survive, and so must day nine's, which is not yet swept.
    await writeFile(join(root, "snapshots", "2030-03-10.json.gz"), "not gzip");
    const result = await collectGarbage(root, [eleven as ManifestEntry], { today, keepDays: 2 });
    expect(result).toMatchObject({ snapshotsRemoved: 1, objectsRemoved: 0, sweepSkipped: true });
    expect((await readdir(join(root, "snapshots"))).sort()).toEqual(["2030-03-10.json.gz", "2030-03-11.json.gz"]);
    expect(await stat(objectPath(root, nine))).toBeTruthy();
    expect(await stat(objectPath(root, ten))).toBeTruthy();
  });
});

describe("readers", () => {
  it.skipIf(process.getuid?.() === 0)("can read a replica it may not write", async () => {
    fake.folder("f", "Folder");
    fake.file("a", "a.txt", "readable", ["f"]);
    await syncWith().cycle();
    await chmod(root, 0o500);
    const replica = openReplica(root, { staleSeconds: 600, now: () => today });
    const view = await replica.current();
    expect(await replica.text(view.byId.get("a") as ManifestEntry)).toBe("readable");
    expect((await replica.freshness()).stale).toBe(false);
  });
});

describe("the command", () => {
  it("refuses to start without DRIVE_REPLICA_ROOT", async () => {
    expect(await runReplicaCommand(["sync", "--once"], {})).toBe(2);
    expect(await runReplicaCommand(["sync"], { DRIVE_REPLICA_ROOT: root })).toBe(2);
  });

  it("exits 3 while another sync holds the writer lock, whatever state directory it uses", async () => {
    const credentials = join(root, "credentials.json");
    await writeFile(credentials, "{}");
    const lockFile = join(root, ".writer.lock");
    await writeFile(lockFile, "");
    const release = await lockfile.lock(lockFile, { stale: 60_000 });
    try {
      const env = { DRIVE_REPLICA_ROOT: root, DRIVE_CREDENTIALS: credentials, GOOGLE_STATE_DIR: join(root, "state") };
      expect(await runReplicaCommand(["sync", "--once"], env)).toBe(3);
      expect(await runReplicaCommand(["sync", "--once"], { ...env, DRIVE_REPLICA_STATE_DIR: join(root, "elsewhere") })).toBe(3);
    } finally {
      await release();
    }
  });

  it("check: 2 before the first cycle, 0 when fresh, 1 when stale or failing", async () => {
    const env = { DRIVE_REPLICA_ROOT: root, DRIVE_REPLICA_STALE_SECONDS: "600" };
    expect(await runReplicaCommand(["check"], env)).toBe(2);
    fake.file("a", "a.txt", "x");
    today = new Date();
    await syncWith().cycle();
    expect(await runReplicaCommand(["check"], env)).toBe(0);
    today = new Date(Date.now() - 3_600_000);
    await syncWith().cycle();
    expect(await runReplicaCommand(["check"], env)).toBe(1);
  });
});
