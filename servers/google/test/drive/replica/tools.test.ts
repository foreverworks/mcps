import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { unzipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DrivePort } from "../../../src/drive/app/ports.js";
import { DOCUMENT_MIME, SPREADSHEET_MIME } from "../../../src/drive/domain/entries.js";
import { asAppError, type AppError } from "../../../src/drive/domain/errors.js";
import { globMatch, globMatcher } from "../../../src/drive/replica/tools/glob.js";
import { driveGrep } from "../../../src/drive/replica/tools/grep.js";
import { drivePack } from "../../../src/drive/replica/tools/pack.js";
import { driveReadMany } from "../../../src/drive/replica/tools/readMany.js";
import { driveStat } from "../../../src/drive/replica/tools/stat.js";
import { driveReplicaStatus } from "../../../src/drive/replica/tools/status.js";
import { driveTree } from "../../../src/drive/replica/tools/tree.js";
import { FORMAT_VERSION, type Manifest, type ManifestEntry } from "../../../src/drive/replica/store.js";
import { publishManifest } from "../../../src/drive/replica/writer.js";
import { buildReplica, depsFor, LONG_NAME, NOW } from "./fixture.js";

const failure = async (promise: Promise<unknown>): Promise<AppError> => {
  const thrown: unknown = await promise.then(
    (value) => {
      throw new Error(`expected a failure, got ${JSON.stringify(value).slice(0, 200)}`);
    },
    (e: unknown) => e,
  );
  const error = asAppError(thrown);
  if (error === undefined) throw thrown;
  return error;
};

let root: string;
const base = { path: "", folderId: "", glob: [] as string[], asOf: "" };
const tree = (extra: Partial<Parameters<typeof driveTree>[1]> = {}) => ({ ...base, depth: 10, includeFolders: true, limit: 2000, ...extra });
const grep = (pattern: string, extra: Partial<Parameters<typeof driveGrep>[1]> = {}) => ({ ...base, pattern, ignoreCase: false, fixedStrings: false, context: 0, maxMatches: 200, ...extra });
const readMany = (extra: Partial<Parameters<typeof driveReadMany>[1]> = {}) => ({ ...base, maxBytes: 200_000, live: false, ...extra });
const pack = (extra: Partial<Parameters<typeof drivePack>[1]> = {}) => ({ ...base, format: "zip" as const, saveDir: "", filename: "", ...extra });

beforeAll(async () => {
  root = (await buildReplica()).root;
});

describe("globs", () => {
  it("match the path inside a folder", () => {
    const hit = globMatch;
    expect(hit("*.md", "notes.md")).toBe(true);
    expect(hit("*.md", "a/notes.md")).toBe(false);
    expect(hit("**/*.md", "a/b/notes.md")).toBe(true);
    expect(hit("**/*.md", "notes.md")).toBe(true);
    expect(hit("a?.txt", "ab.txt")).toBe(true);
    expect(hit("a?.txt", "a/.txt")).toBe(false);
    expect(hit("*.{md,txt}", "x.txt")).toBe(true);
    expect(hit("*.{md,txt}", "x.pdf")).toBe(false);
    expect(hit("[ab]*.txt", "b1.txt")).toBe(true);
    expect(hit("[!ab]*.txt", "b1.txt")).toBe(false);
    expect(hit("dir/**", "dir/x/y")).toBe(true);
    expect(hit("a.b", "axb")).toBe(false);
    expect(hit("dir/**", "dir")).toBe(false);
    expect(hit("**/b/**/c.txt", "b/c.txt")).toBe(true);
    expect(hit("**/b/**/c.txt", "x/y/b/z/c.txt")).toBe(true);
    expect(hit("**/b/**/c.txt", "x/y/c.txt")).toBe(false);
    expect(hit("a/{b,c/{d,e}}/f", "a/c/e/f")).toBe(true);
    expect(hit("a/{b,c/{d,e}}/f", "a/c/f")).toBe(false);
    expect(hit("[a-c]x", "bx")).toBe(true);
    expect(hit("[a-c]x", "dx")).toBe(false);
    expect(hit("a\\*b", "a*b")).toBe(true);
    expect(hit("a\\*b", "axb")).toBe(false);
    expect(hit("caf?.txt", "caf\u00e9.txt")).toBe(true);
    expect(hit("cafe\u0301.txt", "caf\u00e9.txt")).toBe(true);
    expect(globMatcher([])("anything")).toBe(true);
  });

  it("refuse an unclosed brace or bracket", async () => {
    expect(() => globMatch("{a,b", "a")).toThrow();
    expect(() => globMatch("[ab", "a")).toThrow();
    expect(() => globMatch("{a,[b}", "a")).toThrow();
  });

  it("refuse a pattern that expands to too many alternatives", () => {
    expect(() => globMatch("{a,b}".repeat(7), "a")).toThrow();
    expect(globMatch("{a,b}".repeat(6), "aaaaaa")).toBe(true);
  });

  it("answer a pathological pattern in linear time", () => {
    const started = performance.now();
    expect(globMatcher(["**/".repeat(12) + "q"])(Array.from({ length: 25 }, (_, i) => `seg${i}`).join("/"))).toBe(false);
    expect(globMatch("*a".repeat(30) + "b", "a".repeat(255))).toBe(false);
    expect(globMatch("**/*a".repeat(15) + "b", `${"a/".repeat(100)}a`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe("drive_tree", () => {
  it("lists a folder recursively, sorted by path, with the replica's freshness", async () => {
    const { deps } = depsFor(root);
    const result = await driveTree(deps, tree({ path: "Projects/Alpha" }));
    const paths = result.entries.map((e) => e.path);
    expect(paths).toEqual([...paths].sort());
    expect(paths).toContain("Plan");
    expect(paths).toContain("report.pdf");
    expect(result.folder.path).toBe("Projects/Alpha");
    expect(result.replica.stale).toBe(false);
    expect(result.replica.age_seconds).toBe(60);
    expect(result.truncated).toBe(false);
    const plan = result.entries.find((e) => e.path === "Plan");
    expect(plan).toMatchObject({ id: "d-plan", mimeType: DOCUMENT_MIME, size: null, state: "ok", modified: "2026-03-01T10:00:00Z" });
  });

  it("stops at a depth", async () => {
    const { deps } = depsFor(root);
    const one = await driveTree(deps, tree({ depth: 1 }));
    expect(one.entries.map((e) => e.path)).toEqual(["Archive", "Projects"]);
    const two = await driveTree(deps, tree({ depth: 2 }));
    expect(two.entries.map((e) => e.path)).toContain("Projects/Alpha");
    expect(two.entries.map((e) => e.path)).not.toContain("Projects/Alpha/Plan");
  });

  it("filters by glob and leaves out folders on request", async () => {
    const { deps } = depsFor(root);
    const md = await driveTree(deps, tree({ glob: ["**/*.md", "**/*.pdf"], includeFolders: false }));
    expect(md.entries.map((e) => e.path)).toEqual(["Projects/Alpha/notes.md", "Projects/Alpha/report.pdf"]);
    const withFolders = await driveTree(deps, tree({ glob: ["Projects/**"] }));
    expect(withFolders.counts.folders).toBe(1);
    const filesOnly = await driveTree(deps, tree({ includeFolders: false }));
    expect(filesOnly.counts.folders).toBe(0);
  });

  it("limits what it returns and says so, with counts over everything", async () => {
    const { deps } = depsFor(root);
    const result = await driveTree(deps, tree({ limit: 3 }));
    expect(result.entries).toHaveLength(3);
    expect(result.truncated).toBe(true);
    expect(result.counts.matched).toBeGreaterThan(3);
  });

  it("walks by ids, so a folder is its own subtree whatever its path looks like", async () => {
    const { deps } = depsFor(root);
    const result = await driveTree(deps, tree({ folderId: "f-alpha", includeFolders: false }));
    expect(result.entries.map((e) => e.id)).toContain("s-slash");
    expect(result.entries.find((e) => e.id === "s-slash")?.path).toBe("a/b");
  });

  it("reads a name whichever way its accents are composed", async () => {
    const { deps } = depsFor(root);
    const result = await driveTree(deps, tree({ path: "Projects" }));
    expect(result.entries.map((e) => e.id)).toContain("c-cafe");
    const composed = await driveStat(deps, { ids: [], paths: ["Projects/Café menu.txt"], live: false, asOf: "" });
    expect(composed.items[0]).toMatchObject({ id: "c-cafe" });
  });

  it("refuses a file as a folder and a path that is not there", async () => {
    const { deps } = depsFor(root);
    expect((await failure(driveTree(deps, tree({ path: "Projects/Alpha/Plan" })))).kind).toBe("input");
    expect((await failure(driveTree(deps, tree({ path: "Nowhere" })))).kind).toBe("not_found");
  });

  it("answers with a config error when the server has no replica", async () => {
    const { deps } = depsFor(root);
    const { replica: _gone, ...without } = deps;
    const error = await failure(driveTree(without, tree()));
    expect(error.kind).toBe("config");
    expect(error.message).toContain("DRIVE_REPLICA_ROOT");
  });
});

describe("as_of", () => {
  it("reads the snapshot of a day, and says so", async () => {
    const { deps } = depsFor(root);
    const old = await driveTree(deps, tree({ asOf: "2026-03-01", includeFolders: false }));
    expect(old.entries.map((e) => e.path)).toEqual(["Projects/Alpha/Plan"]);
    expect(old.replica.as_of).toBe("2026-03-01");
    const now = await driveTree(deps, tree({ includeFolders: false }));
    expect(now.entries.length).toBeGreaterThan(old.entries.length);
    expect(now.replica.as_of).toBeUndefined();
  });

  it("refuses a day it has no snapshot for, and a day that is not one", async () => {
    const { deps } = depsFor(root);
    expect((await failure(driveTree(deps, tree({ asOf: "2025-01-01" })))).kind).toBe("not_found");
    expect((await failure(driveTree(deps, tree({ asOf: "yesterday" })))).kind).toBe("input");
  });

  it("applies to grep, read_many, stat and pack too", async () => {
    const { deps } = depsFor(root);
    expect((await driveGrep(deps, grep("TODO", { asOf: "2026-03-01" }))).matches.map((m) => m.id)).toEqual(["d-plan"]);
    const many = await driveReadMany(deps, readMany({ ids: ["n-notes"], asOf: "2026-03-01" }));
    expect(many.files[0]).toMatchObject({ id: "n-notes", error: expect.stringContaining("no such") });
    const stat = await driveStat(deps, { ids: ["n-notes", "d-plan"], paths: [], live: false, asOf: "2026-03-01" });
    expect(stat.items[0]).toHaveProperty("error");
    expect(stat.items[1]).toMatchObject({ id: "d-plan" });
    expect((await failure(drivePack(deps, pack({ ids: ["n-notes"], asOf: "2026-03-01" })))).kind).toBe("input");
  });
});

describe("staleness", () => {
  it("flags an answer older than DRIVE_REPLICA_STALE_SECONDS", async () => {
    const later = depsFor(root, { now: () => new Date(NOW.getTime() + 3_600_000) });
    const result = await driveTree(later.deps, tree({ depth: 1 }));
    expect(result.replica.stale).toBe(true);
    expect(result.replica.age_seconds).toBe(3660);
    expect(result.replica.note).toContain("live: true");
    const tight = depsFor(root, { staleSeconds: 30 });
    expect((await driveTree(tight.deps, tree({ depth: 1 }))).replica.stale).toBe(true);
  });
});

describe("drive_grep", () => {
  it("finds lines with their path, id and number", async () => {
    const { deps } = depsFor(root);
    const result = await driveGrep(deps, grep("TODO", { path: "Projects" }));
    expect(result.matches.map((m) => [m.path, m.line, m.text]).sort()).toEqual([
      ["Projects/Alpha/Plan", 2, "TODO: ship alpha"],
      ["Projects/Alpha/notes.md", 4, "TODO: call Ana"],
      ["Projects/Alpha/report.pdf", 2, "TODO: review numbers"],
    ]);
    expect(result.truncated).toBe(false);
    expect(result.timed_out).toBe(false);
  });

  it("counts the files it could not read text from, and says why", async () => {
    const { deps } = depsFor(root);
    const result = await driveGrep(deps, grep("anything"));
    const without = result.without_text?.map((f) => f.id) ?? [];
    expect(without).toContain("i-photo");
    expect(without).toContain("x-excl");
    expect(without).toContain("t-video");
    expect(without).toContain("x-sheet");
    expect(result.files_without_text).toBe(without.length);
    expect(result.without_text?.find((f) => f.id === "x-excl")?.why).toContain("excluded");
    expect(result.files_searched).toBeGreaterThan(5);
  });

  it("shows context lines, and none at the edges of a file", async () => {
    const { deps } = depsFor(root);
    const result = await driveGrep(deps, grep("gamma", { path: "Projects/Alpha", context: 2 }));
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({ line: 3, before: ["alpha notes", "Beta line"], after: ["TODO: call Ana", ""] });
    const first = await driveGrep(deps, grep("^alpha notes", { path: "Projects/Alpha", context: 1 }));
    expect(first.matches[0]?.before).toBeUndefined();
    expect(first.matches[0]?.after).toEqual(["Beta line"]);
  });

  it("matches without case on request, and the pattern as text with fixed_strings", async () => {
    const { deps } = depsFor(root);
    expect((await driveGrep(deps, grep("beta line", { path: "Projects" }))).matches).toHaveLength(0);
    expect((await driveGrep(deps, grep("beta line", { path: "Projects", ignoreCase: true }))).matches).toHaveLength(1);
    expect((await driveGrep(deps, grep("TODO: (call|ship)", { path: "Projects", fixedStrings: true }))).matches).toHaveLength(0);
    expect((await driveGrep(deps, grep("{}", { path: "Projects", fixedStrings: true }))).matches.map((m) => m.id)).toEqual(["n-manifest"]);
    expect((await driveGrep(deps, grep("a.b", { path: "Projects", fixedStrings: true }))).matches).toHaveLength(0);
  });

  it("stops at max_matches and says it truncated", async () => {
    const { deps } = depsFor(root);
    const result = await driveGrep(deps, grep("TODO", { maxMatches: 2 }));
    expect(result.matches).toHaveLength(2);
    expect(result.truncated).toBe(true);
    const exact = await driveGrep(deps, grep("TODO", { maxMatches: 3 }));
    expect(exact.matches).toHaveLength(3);
    expect(exact.truncated).toBe(false);
  });

  it("narrows by glob inside the folder, and by ids", async () => {
    const { deps } = depsFor(root);
    const md = await driveGrep(deps, grep("TODO", { path: "Projects/Alpha", glob: ["*.md"] }));
    expect(md.matches.map((m) => m.id)).toEqual(["n-notes"]);
    const ids = await driveGrep(deps, grep("TODO", { ids: ["d-plan", "p-report"] }));
    expect(ids.matches.map((m) => m.id).sort()).toEqual(["d-plan", "p-report"]);
    const folder = await driveGrep(deps, grep("TODO", { ids: ["f-archive"] }));
    expect(folder.matches).toHaveLength(0);
    expect(folder.files_without_text).toBe(3);
  });

  it("cuts a long line around the match", async () => {
    const { deps } = depsFor(root);
    const result = await driveGrep(deps, grep("MARK", { ids: ["l-long"] }));
    expect(result.matches).toHaveLength(0);
    // a file with one very long line, built here
    const { root: other } = await buildReplicaWith("x".repeat(2000) + "NEEDLE" + "y".repeat(2000));
    const long = await driveGrep(depsFor(other).deps, grep("NEEDLE"));
    const text = long.matches[0]?.text ?? "";
    expect(text).toContain("NEEDLE");
    expect(text.length).toBeLessThanOrEqual(502);
    expect(text.startsWith("…")).toBe(true);
    expect(text.endsWith("…")).toBe(true);
  });

  it("refuses an invalid or oversize pattern before running anything", async () => {
    const { deps } = depsFor(root);
    expect((await failure(driveGrep(deps, grep("(unclosed")))).kind).toBe("input");
    expect((await failure(driveGrep(deps, grep("x".repeat(1001))))).kind).toBe("input");
    expect((await failure(driveGrep(deps, grep("")))).kind).toBe("input");
  });

  it("stops a runaway pattern at its deadline and answers what it found", async () => {
    const { deps } = depsFor(root, { grepDeadlineMs: 400 });
    const started = Date.now();
    const result = await driveGrep(deps, grep("(a+)+$", { path: "Projects/Alpha", ids: [] }));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.timed_out).toBe(true);
    expect(result.note).toContain("deadline");
    // Files searched before the stuck line are not lost: the plan and the report have no line of a's only.
    expect(result.files_searched).toBeLessThan(20);
  });
});

/** A one-file replica, for a case the shared fixture does not hold. */
const buildReplicaWith = async (text: string): Promise<{ readonly root: string }> => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { ensureLayout, publishManifest, putText, writeStatus } = await import("../../../src/drive/replica/writer.js");
  const { FORMAT_VERSION } = await import("../../../src/drive/replica/store.js");
  const dir = mkdtempSync(join(tmpdir(), "replica-one-"));
  await ensureLayout(dir);
  const blob = await putText(dir, text);
  const base = { parents: ["r"], folder: false, size: 1, md5: null, sha256: null, modifiedTime: null, state: "ok" as const, object: null, exportFormat: null, extras: [], mimeType: "text/plain" };
  await publishManifest(dir, {
    version: FORMAT_VERSION, generatedAt: NOW.toISOString(), cursorAt: NOW.toISOString(), rootId: "r",
    entries: [{ ...base, id: "one", name: "one.txt", path: "one.txt", text: blob }],
  });
  await writeStatus(dir, { version: FORMAT_VERSION, ok: true, phase: "steady", syncedAt: NOW.toISOString(), cursorAt: null, lastCycleAt: NOW.toISOString(), pending: 0, counts: { files: 1, folders: 0, ok: 1, excluded: 0, too_large: 0, export_failed: 0, pending: 0 }, intervalSeconds: 60 });
  return { root: dir };
};

describe("drive_read_many", () => {
  it("reads files in order by ids and paths, and reports what has no text", async () => {
    const { deps } = depsFor(root);
    const result = await driveReadMany(deps, readMany({ ids: ["n-notes", "i-photo", "x-excl"], paths: ["Projects/Alpha/Plan"] }));
    const [notes, photo, excl, plan] = result.files;
    expect(notes).toMatchObject({ id: "n-notes", path: "Projects/Alpha/notes.md", state: "ok", truncated: false });
    expect(notes?.text).toContain("alpha notes");
    expect(photo?.error).toContain("no text");
    expect(photo?.text).toBeUndefined();
    expect(excl).toMatchObject({ state: "excluded" });
    expect(excl?.error).toContain("live: true");
    expect(plan?.text).toContain("ship alpha");
    expect(result.replica.stale).toBe(false);
  });

  it("reads a folder with a glob", async () => {
    const { deps } = depsFor(root);
    const result = await driveReadMany(deps, readMany({ path: "Projects/Alpha", glob: ["*.pdf", "*.md"] }));
    expect(result.files.map((f) => f.id)).toEqual(["n-notes", "p-report"]);
  });

  it("stops at the byte cap, cutting on a character and listing the rest as not read", async () => {
    const { deps } = depsFor(root);
    const result = await driveReadMany(deps, readMany({ ids: ["n-notes", "p-report", "d-plan"], maxBytes: 30 }));
    expect(result.bytes_returned).toBeLessThanOrEqual(30);
    expect(result.files[0]).toMatchObject({ id: "n-notes", truncated: true });
    expect(result.files).toHaveLength(1);
    expect(result.not_read?.map((f) => f.id)).toEqual(["p-report", "d-plan"]);
  });

  it("does not split a multi-byte character at the cap", async () => {
    const { root: other } = await buildReplicaWith("é".repeat(10));
    const result = await driveReadMany(depsFor(other).deps, readMany({ ids: ["one"], maxBytes: 5 }));
    expect(result.files[0]?.text).toBe("éé");
    expect(result.files[0]?.bytes).toBe(4);
  });

  it("asks for something to read", async () => {
    const { deps } = depsFor(root);
    expect((await failure(driveReadMany(deps, readMany()))).kind).toBe("input");
  });

  it("lists an id the replica does not hold", async () => {
    const { deps } = depsFor(root);
    const result = await driveReadMany(deps, readMany({ ids: ["nope"] }));
    expect(result.files[0]).toMatchObject({ id: "nope", state: "unknown" });
  });

  it("reads Drive itself with live: a Doc as Markdown, a Sheet as CSV, other files downloaded and extracted", async () => {
    const exported: { id: string; mime: string }[] = [];
    const drive = {
      exportText: async (id: string, mime: string) => {
        exported.push({ id, mime });
        return `live ${id}`;
      },
      download: async (id: string) => Buffer.from(`downloaded ${id}`),
      get: async (id: string) => ({ id, name: "Fresh.txt", mimeType: "text/plain", size: "5" }),
    } as unknown as DrivePort;
    const { deps } = depsFor(root, { drive });
    const result = await driveReadMany(deps, readMany({ ids: ["d-plan", "x-sheet", "n-notes", "brand-new"], live: true }));
    expect(result.source).toBe("drive");
    expect(exported).toEqual([{ id: "d-plan", mime: "text/markdown" }, { id: "x-sheet", mime: "text/csv" }]);
    expect(result.files.map((f) => f.text)).toEqual(["live d-plan", "live x-sheet", "downloaded n-notes", "downloaded brand-new"]);
    const together = await failure(driveReadMany(deps, readMany({ ids: ["d-plan"], live: true, asOf: "2026-03-01" })));
    expect(together.kind).toBe("input");
  });

  it("refuses a live read of a file over 50 MB, saying so for that file only", async () => {
    const drive = { download: async () => Buffer.from("x"), get: async () => ({}) } as unknown as DrivePort;
    const { root: other } = await buildReplicaWith("small");
    const { deps } = depsFor(other, { drive });
    const view = await deps.replica?.store.current();
    const entry = view?.byId.get("one");
    expect(entry).toBeDefined();
    // size comes from the manifest: patch a copy through a manifest with a huge size
    const { writeFile } = await import("node:fs/promises");
    const manifest = JSON.parse(readFileSync(join(other, "manifest.json"), "utf8"));
    manifest.entries[0].size = 60 * 1024 * 1024;
    await writeFile(join(other, "manifest.json"), JSON.stringify(manifest));
    const result = await driveReadMany(depsFor(other, { drive }).deps, readMany({ ids: ["one"], live: true }));
    expect(result.files[0]?.error).toContain("50");
  });
});

describe("drive_stat", () => {
  it("describes items by id and by path, and names what is missing", async () => {
    const { deps } = depsFor(root);
    const result = await driveStat(deps, { ids: ["d-plan", "x-excl", "missing"], paths: ["Projects/Alpha/report.pdf"], live: false, asOf: "" });
    expect(result.source).toBe("replica");
    const [plan, excl, missing, pdf] = result.items;
    expect(plan).toMatchObject({ id: "d-plan", path: "Projects/Alpha/Plan", state: "ok", exportFormat: "docx", mimeType: DOCUMENT_MIME });
    expect(plan).toHaveProperty("object.sha256");
    expect(excl).toMatchObject({ state: "excluded", reason: "under an excluded path" });
    expect(missing).toMatchObject({ asked: "missing" });
    expect(pdf).toMatchObject({ id: "p-report", size: 16 });
  });

  it("refuses a path that names two items, listing both ids", async () => {
    const { deps } = depsFor(root);
    const error = await failure(driveStat(deps, { ids: [], paths: ["Projects/Alpha/dup.txt"], live: false, asOf: "" }));
    expect(error.kind).toBe("ambiguous");
    expect(error.kind === "ambiguous" && error.candidates.join(" ")).toMatch(/u-dup1.*u-dup2/);
  });

  it("asks Drive itself with live, and says the answer came from there", async () => {
    const drive = {
      get: async (id: string) => ({ id, name: "Fresh", mimeType: SPREADSHEET_MIME, modifiedTime: "2026-03-10T11:59:59Z" }),
      childrenNamed: async () => [{ id: "by-path", name: "Plan", mimeType: DOCUMENT_MIME }],
    } as unknown as DrivePort;
    const { deps } = depsFor(root, { drive });
    const result = await driveStat(deps, { ids: ["abc"], paths: [], live: true, asOf: "" });
    expect(result.source).toBe("drive");
    expect(result.items[0]).toMatchObject({ id: "abc", name: "Fresh", modified: "2026-03-10T11:59:59Z" });
    expect((await failure(driveStat(deps, { ids: [], paths: [], live: false, asOf: "" }))).kind).toBe("input");
  });
});

describe("drive_replica_status", () => {
  it("reports status.json, freshness, snapshot days and the manifest", async () => {
    const { deps } = depsFor(root);
    const result = await driveReplicaStatus(deps);
    expect(result.status).toMatchObject({ ok: true, phase: "steady" });
    expect(result.replica.stale).toBe(false);
    expect(result.snapshots).toEqual({ days: ["2026-03-01", "2026-03-09"], count: 2 });
    expect(result.manifest).toMatchObject({ generated_at: "2026-03-10T11:59:00Z", root_id: "root0" });
    expect(result.manifest?.entries).toBeGreaterThan(10);
  });

  it("answers for a replica that has published nothing yet", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const empty = mkdtempSync(join(tmpdir(), "replica-empty-"));
    const result = await driveReplicaStatus(depsFor(empty).deps);
    expect(result.manifest).toBeNull();
    expect(result.status).toBeNull();
    expect(result.replica.stale).toBe(true);
    expect(result.note).toContain("first sync");
  });
});

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

describe("drive_pack", () => {
  it("writes a zip with every ok file, exports with their extension, safe names and a manifest", async () => {
    const { deps, outbox } = depsFor(root);
    const result = await drivePack(deps, pack({ path: "Projects/Alpha", filename: "alpha" }));
    expect(result.path).toBe(join(outbox, "alpha.zip"));
    const bytes = readFileSync(result.path);
    expect(result.bytes).toBe(bytes.length);
    expect(result.sha256).toBe(sha256(bytes));
    const files = unzipSync(bytes);
    const names = Object.keys(files).sort();
    expect(names).toContain("MANIFEST.json");
    expect(names).toContain("Plan.docx");
    expect(Buffer.from(files["Plan.docx"] as Uint8Array).toString()).toBe("docx bytes of the plan");
    expect(names).toContain("report.pdf");
    expect(names).toContain("photo.png");
    expect(names).toContain(".._evil");
    expect(names).toContain("a_b");
    expect(names).toContain("dup (u-dup1).txt");
    expect(names).toContain("dup (u-dup2).txt");
    expect(names).not.toContain("dup.txt");
    expect(names).toContain("MANIFEST (n-manifest).json");
    expect(names).toContain(LONG_NAME);
    for (const name of names) {
      expect(name.startsWith("/")).toBe(false);
      expect(name.split("/")).not.toContain("..");
      expect(name).not.toContain("\\");
    }
    const manifest = JSON.parse(Buffer.from(files["MANIFEST.json"] as Uint8Array).toString());
    expect(manifest.items).toHaveLength(names.length - 1);
    expect(manifest.items.find((i: { id: string }) => i.id === "d-plan")).toMatchObject({ archive_path: "Plan.docx", state: "ok", path: "Projects/Alpha/Plan", object: { sha256: expect.any(String) } });
    expect(result.files_packed).toBe(names.length - 1);
    expect(result.skipped).toEqual([]);
  });

  it("keeps a hostile manifest entry's export format and id out of the archive's paths", async () => {
    const { root: hostileRoot, entries } = await buildReplica();
    const notes = entries.find((e) => e.id === "n-notes") as ManifestEntry;
    const hostile = (id: string): ManifestEntry => ({ ...notes, id, name: "twin", path: "Projects/Alpha/twin", exportFormat: "../../x" });
    const manifest: Manifest = { version: FORMAT_VERSION, generatedAt: "2026-03-10T11:59:00Z", cursorAt: "2026-03-10T11:59:00Z", rootId: "root0", entries: [...entries, hostile("a/../b"), hostile("c\\..\\d")] };
    await publishManifest(hostileRoot, manifest);
    const { deps } = depsFor(hostileRoot);
    const zipped = await drivePack(deps, pack({ path: "Projects/Alpha", filename: "hostile" }));
    const tarred = await drivePack(deps, pack({ path: "Projects/Alpha", filename: "hostile", format: "tar" }));
    const zipNames = Object.keys(unzipSync(readFileSync(zipped.path)));
    const tarNames = execFileSync("tar", ["-tf", tarred.path], { encoding: "utf8" }).split("\n").filter((n) => n !== "");
    for (const names of [zipNames, tarNames]) {
      expect(names.filter((n) => n.startsWith("twin"))).toHaveLength(2);
      for (const name of names) {
        expect(name.startsWith("/")).toBe(false);
        expect(name.split("/")).not.toContain("..");
        expect(name).not.toContain("\\");
        expect(name).not.toContain("/");
      }
    }
  });

  it("lists items it could not pack in the manifest and in its answer, and packs the rest", async () => {
    const { deps } = depsFor(root);
    const result = await drivePack(deps, pack({ path: "Archive" }));
    expect(result.files_packed).toBe(0);
    expect(result.skipped.map((s) => s.id).sort()).toEqual(["t-video", "x-excl", "x-sheet"]);
    const files = unzipSync(readFileSync(result.path));
    expect(Object.keys(files)).toEqual(["MANIFEST.json"]);
    const manifest = JSON.parse(Buffer.from(files["MANIFEST.json"] as Uint8Array).toString());
    expect(manifest.items.map((i: { state: string; archive_path: unknown }) => [i.state, i.archive_path]).sort()).toEqual([
      ["excluded", null],
      ["export_failed", null],
      ["too_large", null],
    ]);
  });

  it("packs a list of ids, each file at the top and a folder under its own name", async () => {
    const { deps } = depsFor(root);
    const result = await drivePack(deps, pack({ ids: ["d-plan", "f-archive", "i-photo"], glob: [] }));
    const names = Object.keys(unzipSync(readFileSync(result.path))).sort();
    expect(names).toEqual(["MANIFEST.json", "Plan.docx", "photo.png"]);
    const nested = await drivePack(deps, pack({ ids: ["f-alpha"], glob: ["*.pdf"], filename: "nested" }));
    expect(Object.keys(unzipSync(readFileSync(nested.path))).sort()).toEqual(["Alpha/report.pdf", "MANIFEST.json"]);
  });

  it("writes a tar that tar itself reads, with long and odd names intact", async () => {
    const { deps } = depsFor(root);
    const result = await drivePack(deps, pack({ path: "Projects/Alpha", format: "tar", filename: "alpha" }));
    expect(result.path.endsWith("alpha.tar")).toBe(true);
    const listing = execFileSync("tar", ["-tf", result.path], { encoding: "utf8" }).trim().split("\n").sort();
    expect(listing).toContain("MANIFEST.json");
    expect(listing).toContain("Plan.docx");
    expect(listing).toContain(LONG_NAME);
    expect(listing).toContain(".._evil");
    expect(listing).toContain("dup (u-dup2).txt");
    expect(listing.some((n) => n.startsWith("/") || n.includes("../"))).toBe(false);
    execFileSync("tar", ["-tvf", result.path]);
    const manifest = JSON.parse(execFileSync("tar", ["-xOf", result.path, "MANIFEST.json"], { encoding: "utf8" }));
    expect(manifest.items.length).toBe(listing.length - 1);
    expect(execFileSync("tar", ["-xOf", result.path, "Plan.docx"], { encoding: "utf8" })).toBe("docx bytes of the plan");
    expect(execFileSync("tar", ["-xOf", result.path, LONG_NAME], { encoding: "utf8" })).toBe("a long named file");
    expect(result.sha256).toBe(sha256(readFileSync(result.path)));
  });

  it("refuses a selection over the cap before it writes anything", async () => {
    const { deps, outbox } = depsFor(root, { packMaxBytes: 20 });
    const error = await failure(drivePack(deps, pack({ path: "Projects/Alpha" })));
    expect(error.kind).toBe("input");
    expect(error.message).toContain("DRIVE_REPLICA_PACK_MAX_BYTES");
    expect(readdirSync(outbox)).toEqual([]);
  });

  it("refuses a damaged object and leaves no archive behind", async () => {
    const { root: damaged } = await buildReplica();
    const { deps, outbox } = depsFor(damaged);
    const view = await deps.replica?.store.current();
    const sha = view?.byId.get("n-notes")?.object?.sha256 as string;
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(damaged, "objects", sha.slice(0, 2), sha), "alpha notes\nBeta line\ngamma line\nTODO: call Bob\n");
    const error = await failure(drivePack(deps, pack({ path: "Projects/Alpha" })));
    expect(error.message).toContain("damaged");
    expect(readdirSync(outbox)).toEqual([]);
  });

  it("takes a save_dir inside the downloads folder and refuses one outside", async () => {
    const { deps, outbox } = depsFor(root);
    const inside = await drivePack(deps, pack({ ids: ["d-plan"], saveDir: "packs/one" }));
    expect(inside.path.startsWith(join(outbox, "packs/one"))).toBe(true);
    expect(existsSync(inside.path)).toBe(true);
    expect((await failure(drivePack(deps, pack({ ids: ["d-plan"], saveDir: "../out" })))).kind).toBe("input");
  });

  it("needs a folder or ids, not both, and a downloads folder", async () => {
    const { deps } = depsFor(root);
    expect((await failure(drivePack(deps, pack()))).kind).toBe("input");
    expect((await failure(drivePack(deps, pack({ ids: ["d-plan"], path: "Projects" })))).kind).toBe("input");
    const { downloads: _none, ...without } = deps;
    expect((await failure(drivePack(without, pack({ ids: ["d-plan"] })))).kind).toBe("config");
  });
});

// root writes through a mode without w, so there is nothing to prove as root
describe.skipIf(process.getuid?.() === 0)("a read-only replica", () => {
  const lock = (mode: string): void => void execFileSync("chmod", ["-R", mode, root]);

  beforeAll(() => lock("a-w"));
  afterAll(() => lock("u+w"));

  it("answers every tool", async () => {
    const { deps } = depsFor(root);
    expect((await driveTree(deps, tree({ path: "Projects" }))).entries.length).toBeGreaterThan(3);
    expect((await driveGrep(deps, grep("TODO"))).matches.length).toBe(3);
    expect((await driveReadMany(deps, readMany({ ids: ["n-notes"] }))).files[0]?.text).toContain("alpha");
    expect((await driveStat(deps, { ids: ["d-plan"], paths: [], live: false, asOf: "" })).items[0]).toMatchObject({ id: "d-plan" });
    expect((await driveReplicaStatus(deps)).snapshots.count).toBe(2);
    expect((await driveTree(deps, tree({ asOf: "2026-03-01" }))).entries.length).toBeGreaterThan(0);
    const zip = await drivePack(deps, pack({ path: "Projects/Alpha" }));
    expect(statSync(zip.path).size).toBe(zip.bytes);
    const tarball = await drivePack(deps, pack({ path: "Projects/Alpha", format: "tar" }));
    expect(statSync(tarball.path).size).toBe(tarball.bytes);
  });
});
