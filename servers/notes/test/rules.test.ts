import { describe, expect, it } from "vitest";

import { classifyFiles, missingUnderPrefix, planFile } from "../src/domain/importing.js";
import { withinBudget } from "../src/domain/budget.js";
import { folderPrefixProblem, pathProblem, prefixProblem, stemOf } from "../src/domain/path.js";
import { allows, readableLayers, rightOf } from "../src/domain/rights.js";
import type { NotesConfig } from "../src/domain/config.js";
import { checkBase } from "../src/domain/versioning.js";
import { sha256Of } from "../src/domain/note.js";

const config: NotesConfig = {
  layers: { shared: { links: "report", indexes: [] }, "box-a": { links: "report", indexes: [] }, private: { links: "strict", indexes: [] } },
  clients: {
    "box-a": { shared: "write", "box-a": "write", private: "none" },
    indexer: { shared: "read" },
    ghost: { nowhere: "write" },
  },
  maxNoteBytes: 100,
  eventRetentionDays: 30,
};

describe("rights", () => {
  it("gives each client what the config says per layer", () => {
    expect(rightOf(config, "box-a", "shared")).toBe("write");
    expect(rightOf(config, "indexer", "shared")).toBe("read");
    expect(rightOf(config, "box-a", "private")).toBe("none");
  });

  it("gives nothing in a layer the client does not name, to an unknown client, or in an unknown layer", () => {
    expect(rightOf(config, "indexer", "box-a")).toBe("none");
    expect(rightOf(config, "stranger", "shared")).toBe("none");
    expect(rightOf(config, "ghost", "nowhere")).toBe("none");
    expect(rightOf(config, "box-a", "nowhere")).toBe("none");
    expect(rightOf(config, "__proto__", "shared")).toBe("none");
    expect(rightOf(config, "box-a", "constructor")).toBe("none");
  });

  it("lets write imply read and nothing imply more", () => {
    expect(allows("write", "read")).toBe(true);
    expect(allows("write", "write")).toBe(true);
    expect(allows("read", "write")).toBe(false);
    expect(allows("read", "read")).toBe(true);
    expect(allows("none", "read")).toBe(false);
  });

  it("lists the layers a client reads, in the config's order", () => {
    expect(readableLayers(config, "box-a")).toEqual(["shared", "box-a"]);
    expect(readableLayers(config, "indexer")).toEqual(["shared"]);
    expect(readableLayers(config, "stranger")).toEqual([]);
  });
});

describe("paths", () => {
  it.each(["a.md", "notes/a.md", "a b/ünï.md", "deep/er/still/x.y.md", ".md"])("accepts %s", (path) => {
    expect(pathProblem(path)).toBeUndefined();
  });

  it.each([
    ["", "empty"],
    ["/a.md", "leading /"],
    ["a.txt", ".md"],
    ["a/../b.md", ".."],
    ["../a.md", ".."],
    ["a/./b.md", "."],
    ["a//b.md", "empty segment"],
    ["a/", ".md"],
    ["a\\b.md", "backslash"],
    ["a\u0000.md", "NUL"],
    ["\ud800.md", "not valid text"],
    [`${"x".repeat(510)}.md`, "512"],
  ])("refuses %j", (path, why) => {
    expect(pathProblem(path)).toContain(why);
  });

  it("holds a prefix to the same shape, allowing the empty one", () => {
    expect(prefixProblem("")).toBeUndefined();
    expect(prefixProblem("notes/")).toBeUndefined();
    expect(prefixProblem("no")).toBeUndefined();
    expect(prefixProblem("/notes")).toContain("relative");
    expect(prefixProblem("a/../")).toContain("..");
  });

  it("asks a full sync for a folder: empty, or ending in /", () => {
    expect(folderPrefixProblem("")).toBeUndefined();
    expect(folderPrefixProblem("notes/")).toBeUndefined();
    expect(folderPrefixProblem("a/b/")).toBeUndefined();
    expect(folderPrefixProblem("notes")).toContain("end in /");
    expect(folderPrefixProblem("notes/a")).toContain("end in /");
  });

  it("names a note by its file stem", () => {
    expect(stemOf("a/b/boiler.md")).toBe("boiler");
    expect(stemOf("boiler.md")).toBe("boiler");
    expect(stemOf("a.b.md")).toBe("a.b");
  });
});

describe("stale writes", () => {
  const live = { version: 3, archived: false };
  it("creates with base 0 only where no live note is", () => {
    expect(checkBase(undefined, 0)).toBe("create");
    expect(checkBase({ version: 2, archived: true }, 0)).toBe("create");
    expect(checkBase(live, 0)).toBe("exists");
  });
  it("changes only from the current version", () => {
    expect(checkBase(live, 3)).toBe("change");
    expect(checkBase(live, 2)).toBe("stale");
    expect(checkBase(live, 4)).toBe("stale");
    expect(checkBase({ version: 2, archived: true }, 2)).toBe("change");
  });
  it("finds nothing to change when there is no note", () => {
    expect(checkBase(undefined, 1)).toBe("not_found");
  });
});

describe("import planning", () => {
  it("refuses bad paths, bad text, big notes and a path named twice, keeping the first", () => {
    const { accepted, refused } = classifyFiles(
      [
        { path: "a.md", content: "ok" },
        { path: "../b.md", content: "x" },
        { path: "c.md", content: "nul\u0000" },
        { path: "d.md", content: "x".repeat(101) },
        { path: "a.md", content: "again" },
        { path: "e.md", content: "é".repeat(50) },
      ],
      100,
    );
    expect(accepted.map((f) => f.path)).toEqual(["a.md", "e.md"]);
    expect(accepted[0]?.sha256).toBe(sha256Of("ok"));
    expect(refused.map((r) => r.path)).toEqual(["../b.md", "c.md", "d.md", "a.md"]);
    expect(refused[2]?.reason).toContain("100");
    expect(refused[3]?.reason).toContain("twice");
  });

  it("plans create, update, unchanged and a revival from what the layer holds", () => {
    const sha = sha256Of("x");
    expect(planFile(undefined, sha)).toBe("create");
    expect(planFile({ sha256: sha, archived: false }, sha)).toBe("unchanged");
    expect(planFile({ sha256: sha256Of("y"), archived: false }, sha)).toBe("update");
    expect(planFile({ sha256: sha, archived: true }, sha)).toBe("update");
  });

  it("finds the live notes a full sync of a prefix left out", () => {
    const live = ["notes/a.md", "notes/b.md", "other/c.md", "notesx/d.md"];
    expect(missingUnderPrefix("notes/", live, new Set(["notes/a.md"]))).toEqual(["notes/b.md"]);
    expect(missingUnderPrefix("", live, new Set(["notes/a.md"]))).toEqual(["notes/b.md", "other/c.md", "notesx/d.md"]);
  });
});

describe("byte budgets", () => {
  const sizes = (items: readonly number[], budget: number) => withinBudget(items, (n) => n, budget);
  it("keeps items while the ones before them are under the budget, and always the first", () => {
    expect(sizes([5, 5, 5, 5], 10)).toEqual([5, 5]);
    expect(sizes([100, 1], 10)).toEqual([100]);
    expect(sizes([3, 3, 3], 100)).toEqual([3, 3, 3]);
    expect(sizes([], 10)).toEqual([]);
  });
});
