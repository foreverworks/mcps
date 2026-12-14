/**
 * Rights and scopes without a database: the rights file as read at start, the scope a client gets, the refusals
 * a write meets, and the rule that nothing a client calls can reach the server's own scope.
 */
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { asAppError } from "../src/domain/errors.js";
import { rightsReport, scopeFor, type Rights } from "../src/domain/rights.js";
import { adminRefusal, canRead, canWrite, pathGranted, partitionPrefixes, partitionRefusal, seesDocument, seesLayer, underPrefix, writeRefusal, writesLayer } from "../src/domain/scope.js";
import { loadRights } from "../src/infra/rights.js";

const RIGHTS: Rights = {
  clients: {
    "box-a": { read: ["memory", "files"], write: [], layers: ["fleet", "box-a"], admin: false },
    writer: { read: [], write: ["files"], layers: [], admin: false },
    admin: { read: ["*"], write: ["*"], layers: ["*"], admin: true },
  },
};

const written = async (value: unknown): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "rag-rights-"));
  const path = join(dir, "rights.json");
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
};

const refusal = async (value: unknown): Promise<string> => {
  try {
    await loadRights({ RAG_RIGHTS_FILE: await written(value) });
  } catch (thrown) {
    const e = asAppError(thrown);
    expect(e?.kind).toBe("config");
    return e?.message ?? "";
  }
  throw new Error("the file was accepted");
};

describe("the rights file", () => {
  it("is off without RAG_RIGHTS_FILE: every client may do everything", async () => {
    expect(await loadRights({})).toBeUndefined();
    const scope = scopeFor(undefined, "anyone");
    expect(canRead(scope, "x") && canWrite(scope, "x") && seesLayer(scope, "y") && scope.admin).toBe(true);
    expect(rightsReport(undefined, scope)).toEqual({ rights: "off" });
  });

  it("reads clients with defaults: no writes, no layers, not an administrator", async () => {
    const rights = await loadRights({ RAG_RIGHTS_FILE: await written({ clients: { reader: { read: ["docs"] } } }) });
    expect(rights?.clients["reader"]).toEqual({ read: ["docs"], write: [], layers: [], admin: false });
  });

  it("stops the server on a key it does not know, a * among names, a bad name, or a file that is not JSON", async () => {
    expect(await refusal({ clients: { a: { read: ["docs"], owner: true } } })).toMatch(/owner/u);
    expect(await refusal({ clients: {}, extra: 1 })).toMatch(/extra/u);
    expect(await refusal({ clients: { a: { read: ["*", "docs"] } } })).toMatch(/stands alone/u);
    expect(await refusal({ clients: { a: { read: ["Not A Name"] } } })).toMatch(/collection name/u);
    expect(await refusal({ clients: { a: { layers: ["a/b"] } } })).toMatch(/layer name/u);
    expect(await refusal("{ not json")).toMatch(/not JSON/u);
    expect(await refusal({ clients: { a: { admin: "yes" } } })).toMatch(/admin/u);
    expect(await refusal({ clients: { a: { write_layers: ["a/b"] } } })).toMatch(/layer name/u);
    expect(await refusal({ clients: { a: { write_layers: ["*", "fleet"] } } })).toMatch(/stands alone/u);
    expect(await refusal({ clients: { a: { paths: ["inbox/writer"] } } })).toMatch(/absolute folder/u);
    expect(await refusal({ clients: { a: { paths: ["*"] } } })).toMatch(/absolute folder/u);
    expect(await refusal({ clients: { a: { paths: "/srv/inbox" } } })).toMatch(/paths/u);
  });

  it("reads write_layers and paths when given, and leaves them out when not", async () => {
    const rights = await loadRights({ RAG_RIGHTS_FILE: await written({ clients: { w: { write: ["notes"], layers: ["fleet", "box-a"], write_layers: ["box-a"], paths: ["/srv/inbox/w/"] }, r: { read: ["notes"] } } }) });
    expect(rights?.clients["w"]).toEqual({ read: [], write: ["notes"], layers: ["fleet", "box-a"], write_layers: ["box-a"], paths: ["/srv/inbox/w/"], admin: false });
    expect(rights?.clients["r"]).toEqual({ read: ["notes"], write: [], layers: [], admin: false });
  });

  it("tells health whether rights are on, and only an administrator the client names", () => {
    expect(rightsReport(RIGHTS, scopeFor(RIGHTS, "box-a"))).toEqual({ rights: "on" });
    expect(rightsReport(RIGHTS, scopeFor(RIGHTS, "admin"))).toEqual({ rights: "on", clients: ["admin", "box-a", "writer"] });
  });
});

describe("a client's scope", () => {
  it("reads what it reads or writes, sees its layers, and a client the file does not name gets nothing", () => {
    const boxA = scopeFor(RIGHTS, "box-a");
    expect([canRead(boxA, "memory"), canRead(boxA, "vault"), canWrite(boxA, "memory")]).toEqual([true, false, false]);
    expect(partitionPrefixes(boxA)).toEqual(["notes:box-a/", "notes:fleet/"]);
    expect(seesDocument(boxA, "notes", "notes:box-a/x.md")).toBe(true);
    expect(seesDocument(boxA, "notes", "notes:box-b/x.md")).toBe(false);
    // A kind without partitions is seen whole.
    expect(seesDocument(boxA, "file", "file:/srv/x.md")).toBe(true);
    // Writing a collection implies reading it.
    const writer = scopeFor(RIGHTS, "writer");
    expect([canRead(writer, "files"), canWrite(writer, "files"), canRead(writer, "memory")]).toEqual([true, true, false]);
    const stranger = scopeFor(RIGHTS, "stranger");
    expect([canRead(stranger, "memory"), canWrite(stranger, "files"), stranger.admin]).toEqual([false, false, false]);
    expect(partitionPrefixes(stranger)).toEqual([]);
  });

  it("refuses a write as missing where it cannot read, as forbidden where it only reads", () => {
    // Exactly what a collection that does not exist is told.
    expect(writeRefusal(scopeFor(RIGHTS, "box-a"), "vault")).toEqual({ kind: "not_found", message: 'no collection named "vault"; create_collection makes one' });
    expect(writeRefusal(scopeFor(RIGHTS, "box-a"), "memory")?.kind).toBe("forbidden");
    expect(writeRefusal(scopeFor(RIGHTS, "writer"), "files")).toBeUndefined();
    expect(partitionRefusal(scopeFor(RIGHTS, "box-a"), "notes", "notes:box-b/x.md")?.kind).toBe("forbidden");
    expect(adminRefusal(scopeFor(RIGHTS, "box-a"), "drop_collection")?.kind).toBe("forbidden");
    expect(adminRefusal(scopeFor(RIGHTS, "admin"), "drop_collection")).toBeUndefined();
  });
});

describe("write layers", () => {
  const rights: Rights = {
    clients: {
      default: { read: [], write: ["memory"], layers: ["fleet", "box-a"], admin: false },
      own: { read: [], write: ["memory"], layers: ["fleet", "box-a"], write_layers: ["box-a"], admin: false },
      wider: { read: [], write: ["memory"], layers: ["box-a"], write_layers: ["*"], admin: false },
    },
  };

  it("default to the layers a client sees, and never reach past them", () => {
    const fallback = scopeFor(rights, "default");
    expect([writesLayer(fallback, "fleet"), writesLayer(fallback, "box-a"), writesLayer(fallback, "box-b")]).toEqual([true, true, false]);
    const own = scopeFor(rights, "own");
    expect([writesLayer(own, "fleet"), writesLayer(own, "box-a"), seesLayer(own, "fleet")]).toEqual([false, true, true]);
    expect(partitionPrefixes(own)).toEqual(["notes:box-a/", "notes:fleet/"]);
    expect(partitionPrefixes(own, "write")).toEqual(["notes:box-a/"]);
    // "*" in write_layers is still only what it sees.
    const wider = scopeFor(rights, "wider");
    expect([writesLayer(wider, "box-a"), writesLayer(wider, "box-b")]).toEqual([true, false]);
    expect(partitionPrefixes(wider, "write")).toEqual(["notes:box-a/"]);
  });

  it("refuse a document of a layer it reads and may not write, naming the rule", () => {
    const own = scopeFor(rights, "own");
    expect(partitionRefusal(own, "notes", "notes:box-a/x.md")).toBeUndefined();
    expect(partitionRefusal(own, "notes", "notes:fleet/x.md")).toEqual({ kind: "forbidden", message: 'notes:fleet/x.md belongs to a layer that client "own" may read but not write (write_layers)' });
    expect(partitionRefusal(own, "notes", "notes:box-b/x.md")?.message).toMatch(/does not see/u);
    expect(partitionRefusal(own, "file", "file:/srv/x.md")).toBeUndefined();
  });
});

describe("paths", () => {
  const rights: Rights = { clients: { feed: { read: [], write: ["issues"], layers: [], paths: ["/data/issues/"], admin: false }, none: { read: [], write: ["issues"], layers: [], admin: false }, admin: { read: [], write: [], layers: [], admin: true } } };

  it("match whole path components only", () => {
    expect(underPrefix("/data/issues", "/data/issues")).toBe(true);
    expect(underPrefix("/data/issues", "/data/issues/a/b.md")).toBe(true);
    expect(underPrefix("/data/issues", "/data/issues-other/b.md")).toBe(false);
    expect(underPrefix("/data/issues", "/data")).toBe(false);
    expect(underPrefix("/", "/anything")).toBe(true);
  });

  it("give a client only its own folders, normalised, an administrator everything, and a client without paths nothing", () => {
    const feed = scopeFor(rights, "feed");
    expect(feed.paths).toEqual(["/data/issues"]);
    expect(pathGranted(feed, "/data/issues/2026/1.md")).toBe(true);
    expect(pathGranted(feed, "/data/issues-other/1.md")).toBe(false);
    expect(pathGranted(scopeFor(rights, "none"), "/data/issues/1.md")).toBe(false);
    expect(pathGranted(scopeFor(rights, "admin"), "/etc/x")).toBe(true);
    // Without a rights file every caller is an administrator: nothing changes.
    expect(pathGranted(scopeFor(undefined, "anyone"), "/etc/x")).toBe(true);
  });
});

describe("the server's own scope", () => {
  it("is imported by nothing a client calls (src/mcp)", async () => {
    const dir = join(import.meta.dirname, "..", "src", "mcp");
    const files = (await readdir(dir, { recursive: true })).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = await readFile(join(dir, file), "utf8");
      expect(text, file).not.toMatch(/SYSTEM_SCOPE|systemScope/u);
    }
  });
});
