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
import { adminRefusal, canRead, canWrite, partitionPrefixes, partitionRefusal, seesDocument, seesLayer, writeRefusal } from "../src/domain/scope.js";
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
