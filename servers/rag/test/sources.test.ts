/** The source kinds: references, descriptions, filters, recency, the migration's rules and a file's frontmatter, at their edges. */
import { describe, expect, it } from "vitest";

import { parseMigrationPlan } from "../src/app/migration.js";
import { filterFor } from "../src/app/usecases/search.js";
import { asAppError } from "../src/domain/errors.js";
import { describeDocument, overlapping, sameDescription, type Described } from "../src/domain/sources/document.js";
import { FILE } from "../src/domain/sources/file.js";
import { readFrontmatter } from "../src/domain/sources/frontmatter.js";
import { GITHUB_ISSUE } from "../src/domain/sources/githubIssue.js";
import { describeKind, SOURCE_KINDS } from "../src/domain/sources/index.js";
import { parseRef, type SourceKind } from "../src/domain/sources/kind.js";
import { LEGISLATIE } from "../src/domain/sources/legislatie.js";
import { rekey } from "../src/domain/sources/migration.js";
import { NOTES } from "../src/domain/sources/notes.js";
import { ANAF } from "../src/domain/sources/anaf.js";
import { ONRC } from "../src/domain/sources/onrc.js";
import { preferRecent, recencyOf } from "../src/domain/sources/recency.js";
import { URL_KIND } from "../src/domain/sources/url.js";
import { matchesWhere, parseWhere, passes, validOn } from "../src/domain/sources/where.js";

const described = (kind: SourceKind, input: Record<string, unknown>): Described => {
  const out = describeDocument(kind, input);
  if (!out.ok) throw new Error(out.error);
  return out.value;
};
const refusal = (kind: SourceKind, input: Record<string, unknown>): string => {
  const out = describeDocument(kind, input);
  return out.ok ? "" : out.error;
};

const ISSUE_META = { repo: "example/project", number: 12, state: "open", created: "2026-01-02T10:00:00Z", updated: "2026-01-31T09:30:00+02:00" };

describe("references", () => {
  const cases: readonly (readonly [SourceKind, string, boolean])[] = [
    [FILE, "file:/srv/docs/a.md", true],
    [FILE, "file:srv/docs/a.md", false],
    [FILE, "file:/srv/docs/../a.md", false],
    [FILE, "file:/srv//docs/a.md", false],
    [NOTES, "notes:shared/memory/a.md", true],
    [NOTES, "notes:shared/../a.md", false],
    [NOTES, "notes:sha red/a.md", false],
    [GITHUB_ISSUE, "github-issue:example/project#12", true],
    [GITHUB_ISSUE, "github-issue:example/project#0", false],
    [GITHUB_ISSUE, "github-issue:example#12", false],
    [LEGISLATIE, "legislatie:12345/art-2", true],
    [LEGISLATIE, "legislatie:12345", false],
    [ONRC, "onrc:srl/infiintare", true],
    [ONRC, "onrc:sa/infiintare", false],
    [ANAF, "anaf:formulare/d300/structura", true],
    [ANAF, "anaf:efactura/api-upload", true],
    [ANAF, "anaf:saft/nomenclatoare/nc8_2022_taric3-rev-2026", true],
    [ANAF, "anaf:impozite/d300", false],
    [ANAF, "anaf:formulare", false],
    [ANAF, "anaf:formulare/D300", false],
    [ANAF, "anaf:formulare/d300/structura/v2", false],
    [ANAF, "anaf:formulare/d300//structura", false],
    [URL_KIND, "url:https://example.org/a", true],
    [URL_KIND, "url:http://example.org/a", false],
    [URL_KIND, "url:https://EXAMPLE.org/a", false],
    [FILE, "notes:shared/a.md", false],
    [FILE, " file:/srv/a.md", false],
    [FILE, `file:/${"a".repeat(2000)}`, false],
  ];
  it.each(cases)("%s reads %s as a reference: %s", (kind, ref, valid) => {
    expect(parseRef(kind, ref).ok).toBe(valid);
  });

  it("gives back the reference of the parts it reads, for every kind", () => {
    const refs = ["file:/srv/docs/a.md", "notes:shared/memory/a.md", "github-issue:example/project#12", "legislatie:12345/art-2", "onrc:srl/infiintare", "anaf:formulare/d300/structura", "url:https://example.org/a"];
    for (const [i, kind] of SOURCE_KINDS.entries()) {
      const ref = refs[i] as string;
      const parsed = parseRef(kind, ref);
      expect(parsed.ok && kind.format(parsed.parts)).toBe(ref);
      expect(describeKind(kind).reference.startsWith(`${kind.name}:`)).toBe(true);
    }
  });
});

describe("describing a document", () => {
  it("reads a note's version as its number, and its metadata must name the note its reference names", () => {
    const note = described(NOTES, { ref: "notes:shared/memory/a.md", version: 7, meta: { layer: "shared", path: "memory/a.md", modified: "2026-03-01T08:00:00+01:00" } });
    expect(note).toMatchObject({ key: "notes:shared/memory/a.md", version: "7", meta: { modified: "2026-03-01T07:00:00.000Z" } });
    expect(refusal(NOTES, { ref: "notes:shared/memory/a.md", version: 7, meta: { layer: "shared", path: "memory/b.md", modified: "2026-03-01T08:00:00Z" } })).toMatch(/disagrees with the reference: path is "memory\/b.md"/u);
    expect(refusal(NOTES, { ref: "notes:shared/memory/a.md", version: "7a", meta: { layer: "shared", path: "memory/a.md", modified: "2026-03-01T08:00:00Z" } })).toMatch(/^version is/u);
  });

  it("takes an issue's version from its updated time when none is given, and refuses one that is not it", () => {
    expect(described(GITHUB_ISSUE, { ref: "github-issue:example/project#12", meta: ISSUE_META }).version).toBe("2026-01-31T07:30:00.000Z");
    expect(described(GITHUB_ISSUE, { ref: "github-issue:example/project#12", version: "2026-01-31T07:30:00Z", meta: ISSUE_META }).version).toBe("2026-01-31T07:30:00.000Z");
    expect(refusal(GITHUB_ISSUE, { ref: "github-issue:example/project#12", version: "2026-02-01T00:00:00Z", meta: ISSUE_META })).toMatch(/is not meta.updated/u);
    expect(refusal(GITHUB_ISSUE, { ref: "github-issue:example/project#13", meta: ISSUE_META })).toMatch(/disagrees/u);
  });

  it("refuses an unknown key, a missing required field, a value of the wrong type and an enum value it does not have", () => {
    const base = { ref: "github-issue:example/project#12" };
    expect(refusal(GITHUB_ISSUE, { ...base, meta: { ...ISSUE_META, author: "someone" } })).toMatch(/author/u);
    const { state: _, ...stateless } = ISSUE_META;
    expect(refusal(GITHUB_ISSUE, { ...base, meta: stateless })).toMatch(/state/u);
    expect(refusal(GITHUB_ISSUE, { ...base, meta: { ...ISSUE_META, number: "12" } })).toMatch(/number/u);
    expect(refusal(GITHUB_ISSUE, { ...base, meta: { ...ISSUE_META, state: "merged" } })).toMatch(/state/u);
    expect(refusal(GITHUB_ISSUE, { ...base, meta: { ...ISSUE_META, labels: "bug" } })).toMatch(/labels/u);
    // A field given as null is a field left out.
    expect(described(GITHUB_ISSUE, { ...base, meta: { ...ISSUE_META, status: null } }).meta).not.toHaveProperty("status");
  });

  it("describes a tax authority file by its reference, takes its version from the observed day and links its page", () => {
    const meta = { collection: "formulare", document: "d300/structura", observed: "2026-12-18", kind: "structura", url: "https://example.org/d300.pdf" };
    const file = described(ANAF, { ref: "anaf:formulare/d300/structura", meta });
    expect(file).toMatchObject({ key: "anaf:formulare/d300/structura", version: "2026-12-18" });
    expect(ANAF.original({ collection: "formulare", document: "d300/structura" }, meta)).toEqual({ url: "https://example.org/d300.pdf" });
    expect(refusal(ANAF, { ref: "anaf:formulare/d300/structura", meta: { ...meta, document: "d300/schema" } })).toMatch(/disagrees with the reference: document is/u);
    expect(refusal(ANAF, { ref: "anaf:formulare/d300/structura", meta: { ...meta, collection: "saft" } })).toMatch(/disagrees/u);
    expect(refusal(ANAF, { ref: "anaf:formulare/d300/structura", meta: { ...meta, observed: "2026-12-19" }, version: "2026-12-18" })).toMatch(/observed/u);
    const { observed: _, ...unobserved } = meta;
    expect(refusal(ANAF, { ref: "anaf:formulare/d300/structura", meta: unobserved })).toMatch(/observed/u);
  });

  it("checks a day is a day of the calendar", () => {
    const base = { ref: "legislatie:12345/art-2", meta: { act: "12345", unit: "art-2", url: "https://example.org/act", consolidated: "2024-02-29" }, valid_from: "2024-02-29" };
    expect(described(LEGISLATIE, base).version).toBe("2024-02-29");
    expect(refusal(LEGISLATIE, { ...base, meta: { ...base.meta, consolidated: "2023-02-29" }, valid_from: "2023-02-29" })).toMatch(/consolidated/u);
  });

  it("keys a version of a kind with intervals by its reference and version, valid from a day to a later one", () => {
    const meta = { act: "12345", unit: "art-2", url: "https://example.org/act", consolidated: "2024-01-01" };
    const law = described(LEGISLATIE, { ref: "legislatie:12345/art-2", meta, valid_from: "2024-01-01", valid_to: "2025-01-01" });
    expect(law).toMatchObject({ key: "legislatie:12345/art-2@2024-01-01", validFrom: "2024-01-01", validTo: "2025-01-01" });
    expect(refusal(LEGISLATIE, { ref: "legislatie:12345/art-2", meta })).toMatch(/valid_from is required/u);
    expect(refusal(LEGISLATIE, { ref: "legislatie:12345/art-2", meta, valid_from: "2024-01-01", valid_to: "2024-01-01" })).toMatch(/is not after/u);
    expect(refusal(URL_KIND, { ref: "url:https://example.org/a", version: "0".repeat(64), valid_from: "2024-01-01" })).toMatch(/one version at a time/u);
    expect(refusal(FILE, { ref: "file:/srv/a.md", version: "abc", meta: { modified: "2026-01-01T00:00:00Z" } })).toMatch(/^version is/u);
  });

  it("finds two versions of one reference whose days overlap, in any order", () => {
    const meta = (consolidated: string) => ({ act: "12345", unit: "art-2", url: "https://example.org/act", consolidated });
    const v = (from: string, to?: string) => ({ described: described(LEGISLATIE, { ref: "legislatie:12345/art-2", meta: meta(from), valid_from: from, ...(to === undefined ? {} : { valid_to: to }) }), at: from });
    expect(overlapping([v("2024-01-01", "2025-01-01"), v("2025-01-01")])).toBeUndefined();
    expect(overlapping([v("2025-01-01"), v("2024-01-01", "2025-01-02")])).toMatchObject({ first: { at: "2025-01-01" }, second: { at: "2024-01-01" } });
    expect(overlapping([v("2024-01-01"), v("2026-01-01")])).toBeDefined();
  });

  it("tells a stored description that is the same from one that moved, metadata in any order", () => {
    const issue = described(GITHUB_ISSUE, { ref: "github-issue:example/project#12", meta: ISSUE_META });
    const stored = { source_kind: "github-issue", ref: issue.ref, version: issue.version, meta: Object.fromEntries(Object.entries(issue.meta).reverse()) };
    expect(sameDescription(stored, issue)).toBe(true);
    expect(sameDescription({ ...stored, meta: { ...stored.meta, state: "closed" } }, issue)).toBe(false);
    expect(sameDescription({ ...stored, version: undefined }, issue)).toBe(false);
  });
});

describe("where and as_of", () => {
  const scope = [{ collection: "issues", kind: GITHUB_ISSUE }];
  const conditions = (where: unknown) => {
    const parsed = parseWhere(where, scope);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.value;
  };
  const meta = { repo: "example/project", number: 12, state: "open", created: "2026-01-02T10:00:00.000Z", updated: "2026-01-31T07:30:00.000Z", labels: ["bug", "ui"] };

  it("matches equality, a list of values, a range and a label", () => {
    expect(matchesWhere(meta, conditions({ state: "open" }))).toBe(true);
    expect(matchesWhere(meta, conditions({ state: { in: ["closed"] } }))).toBe(false);
    expect(matchesWhere(meta, conditions({ number: { gte: 12, lt: 13 } }))).toBe(true);
    expect(matchesWhere(meta, conditions({ number: { gt: 12 } }))).toBe(false);
    // A datetime in another zone is compared as the stored value is written.
    expect(matchesWhere(meta, conditions({ updated: { gte: "2026-01-31T09:30:00+02:00" } }))).toBe(true);
    expect(matchesWhere(meta, conditions({ updated: { gt: "2026-01-31T09:30:00+02:00" } }))).toBe(false);
    expect(matchesWhere(meta, conditions({ labels: { contains: "ui" } }))).toBe(true);
    expect(matchesWhere(meta, conditions({ status: "triage" }))).toBe(false);
  });

  it("reads a plain day on a datetime field as that day's start in UTC", () => {
    expect(matchesWhere(meta, conditions({ updated: { gte: "2026-01-31" } }))).toBe(true);
    expect(matchesWhere(meta, conditions({ updated: { gte: "2026-02-01" } }))).toBe(false);
    expect(matchesWhere(meta, conditions({ updated: { lt: "2026-01-31" } }))).toBe(false);
    expect(matchesWhere(meta, conditions({ updated: { lt: "2026-02-01" } }))).toBe(true);
    expect(matchesWhere(meta, conditions({ updated: { gte: "2026-01-31", lt: "2026-02-01" } }))).toBe(true);
    expect(matchesWhere(meta, conditions({ updated: { in: ["2026-01-31", "2026-01-31T07:30:00Z"] } }))).toBe(true);
    expect(matchesWhere(meta, conditions({ updated: "2026-01-31" }))).toBe(false);
    expect(matchesWhere({ ...meta, updated: "2026-01-31T00:00:00.000Z" }, conditions({ updated: "2026-01-31" }))).toBe(true);
    // A full datetime still works.
    expect(matchesWhere(meta, conditions({ updated: { gte: "2026-01-31T07:30:00Z", lt: "2026-01-31T07:30:01Z" } }))).toBe(true);
  });

  it("refuses what is neither a day nor an instant on a datetime field", () => {
    for (const bad of ["2026-13-01", "2026-02-30", "2026-1-5", "yesterday", "2026-01-31T07:30", 20260131]) {
      const parsed = parseWhere({ updated: { gte: bad } }, scope);
      expect(parsed.ok, String(bad)).toBe(false);
      if (!parsed.ok) expect(parsed.error).toBe('where.updated: "gte" is not a value of a datetime field');
    }
    expect(parseWhere({ updated: "soon" }, scope).ok).toBe(false);
  });

  it("refuses a field the kind does not declare, a wrong value, a range on what has no order, and a collection without a kind", () => {
    const error = (where: unknown, over = scope) => {
      const parsed = parseWhere(where, over);
      return parsed.ok ? "" : parsed.error;
    };
    expect(error({ author: "someone" })).toMatch(/do not declare "author" \(they declare repo, number/u);
    expect(error({ state: "merged" })).toMatch(/enum/u);
    expect(error({ number: "12" })).not.toBe("");
    expect(error({ state: { gte: "a" } })).not.toBe("");
    expect(error({ labels: "bug" })).toMatch(/contains/u);
    expect(error({ state: { in: [] } })).not.toBe("");
    expect(error({ state: "open" }, [{ collection: "old", kind: undefined } as unknown as (typeof scope)[number]])).toMatch(/no source kind yet/u);
    expect(error({ modified: { gte: "2026-01-01T00:00:00Z" } }, [...scope, { collection: "files", kind: FILE }])).toMatch(/do not declare "modified"/u);
    expect(error([])).toMatch(/object/u);
  });

  it("holds a version from its first day up to, not including, its last, and an unknown bound is open", () => {
    expect(validOn({ valid_from: "2024-01-01", valid_to: "2025-01-01" }, "2024-01-01")).toBe(true);
    expect(validOn({ valid_from: "2024-01-01", valid_to: "2025-01-01" }, "2024-12-31")).toBe(true);
    expect(validOn({ valid_from: "2024-01-01", valid_to: "2025-01-01" }, "2025-01-01")).toBe(false);
    expect(validOn({ valid_from: "2024-01-01" }, "2023-12-31")).toBe(false);
    expect(validOn({}, "1990-01-01")).toBe(true);
    expect(passes({ meta, valid_from: "2024-01-01" }, { conditions: conditions({ state: "open" }), asOf: "2024-06-01" })).toBe(true);
    expect(passes({ meta, valid_from: "2024-01-01" }, { conditions: [], asOf: "2023-06-01" })).toBe(false);
  });

  it("adds no filter to a search without where over collections without intervals, so its query is the one it always was", () => {
    const now = new Date("2026-06-01T12:00:00Z");
    const files = { name: "files", source_kind: "file" };
    const laws = { name: "laws", source_kind: "legislatie" };
    const legacy = { name: "old", source_kind: null };
    expect(filterFor([files, legacy], undefined, undefined, now)).toBeUndefined();
    expect(filterFor([files], {}, undefined, now)).toBeUndefined();
    // A kind with intervals is read as of today unless the call names a day.
    expect(filterFor([laws], undefined, undefined, now)).toEqual({ conditions: [], asOf: "2026-06-01" });
    expect(filterFor([laws], undefined, "2020-01-01", now)).toEqual({ conditions: [], asOf: "2020-01-01" });
  });
});

describe("recency", () => {
  const now = new Date("2026-06-01T00:00:00Z");

  it("is 1 for today, a half a year's half-life later, and 0 for no date", () => {
    expect(recencyOf("2026-06-01", now)).toBe(1);
    expect(recencyOf("2027-01-01", now)).toBe(1);
    expect(recencyOf("2025-06-01", now)).toBeCloseTo(0.5, 5);
    expect(recencyOf(undefined, now)).toBe(0);
    expect(recencyOf("not a date", now)).toBe(0);
  });

  it("lifts a recent result past a neighbour of the same weight, never past one far ahead, and keeps ties in order", () => {
    const items = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
    const dates: Record<string, string> = { second: "2026-06-01", tenth: "2026-06-01" };
    const order = preferRecent(items, (x) => dates[x], now).map((x) => x.item);
    expect(order.slice(0, 2)).toEqual(["second", "first"]);
    // The last passes the one just ahead of it, not the one before that.
    expect(order.slice(-3)).toEqual(["eighth", "tenth", "ninth"]);
    expect(preferRecent(["a", "b"], () => undefined, now).map((x) => x.item)).toEqual(["a", "b"]);
    expect(preferRecent([], () => undefined, now)).toEqual([]);
  });
});

describe("the migration's rules", () => {
  it("rewrites a prefix and keeps the path a file was read from", () => {
    expect(rekey(FILE, { rule: "prefix", from: "/", to: "file:/" }, "/srv/docs/a.md")).toEqual({ ok: true, value: { ref: "file:/srv/docs/a.md", key: "file:/srv/docs/a.md", origin: "/srv/docs/a.md" } });
    expect(rekey(ONRC, { rule: "prefix", from: "onrc/", to: "onrc:" }, "onrc/pfa/infiintare")).toEqual({ ok: true, value: { ref: "onrc:pfa/infiintare", key: "onrc:pfa/infiintare" } });
    expect(rekey(FILE, { rule: "prefix", from: "/", to: "file:/" }, "relative/a.md")).toMatchObject({ ok: false, error: 'it does not start with "/"' });
    expect(rekey(ONRC, { rule: "prefix", from: "onrc/", to: "onrc:" }, "onrc/sa/infiintare")).toMatchObject({ ok: false, error: expect.stringContaining("it maps to") });
  });

  it("reads an issue's repository and number from the end of its file's path", () => {
    expect(rekey(GITHUB_ISSUE, { rule: "github-issue-path" }, "/srv/issues/example/project/12.md")).toMatchObject({ ok: true, value: { ref: "github-issue:example/project#12", origin: "/srv/issues/example/project/12.md" } });
    for (const bad of ["/srv/issues/example/project/012.md", "/srv/issues/project/12.txt", "12.md"]) expect(rekey(GITHUB_ISSUE, { rule: "github-issue-path" }, bad).ok).toBe(false);
  });

  it("reads an act and its unit from a legislation address, its fragment decoded, and refuses what does not decode", () => {
    expect(rekey(LEGISLATIE, { rule: "legislatie-url" }, "https://legislatie.just.ro/Public/DetaliiDocumentAfis/12345#art-2")).toEqual({ ok: true, value: { ref: "legislatie:12345/art-2", key: "legislatie:12345/art-2" } });
    expect(rekey(LEGISLATIE, { rule: "legislatie-url" }, "http://legislatie.just.ro/Public/DetaliiDocument/12345#art%2D2")).toMatchObject({ ok: true, value: { ref: "legislatie:12345/art-2" } });
    expect(rekey(LEGISLATIE, { rule: "legislatie-url" }, "https://legislatie.just.ro/Public/DetaliiDocument/12345#%E0")).toMatchObject({ ok: false });
    expect(rekey(LEGISLATIE, { rule: "legislatie-url" }, "https://example.org/12345#art-2")).toMatchObject({ ok: false });
  });

  it("reads a plan, and refuses one that names a collection twice, a rule of another kind, or a prefix that gives no reference of the kind", () => {
    const plan = parseMigrationPlan(JSON.stringify([{ collection: "docs", source_kind: "file", from: "/", to: "file:/" }, { collection: "issues", source_kind: "github-issue", rule: "github-issue-path" }]), "/srv/rag/plan.json");
    expect(plan.entries.map((e) => [e.collection, e.sourceKind, e.rule.rule])).toEqual([
      ["docs", "file", "prefix"],
      ["issues", "github-issue", "github-issue-path"],
    ]);
    const refused = (entries: unknown): string => {
      try {
        parseMigrationPlan(JSON.stringify(entries), "/srv/rag/plan.json");
        return "";
      } catch (thrown) {
        return asAppError(thrown)?.message ?? "";
      }
    };
    const docs = { collection: "docs", source_kind: "file", from: "/", to: "file:/" };
    expect(refused([docs, docs])).toMatch(/named twice/u);
    expect(refused([{ collection: "docs", source_kind: "file", rule: "github-issue-path" }])).toMatch(/gives github-issue references/u);
    expect(refused([{ ...docs, to: "/" }])).toMatch(/does not start with file:/u);
    expect(refused([{ collection: "docs", source_kind: "file" }])).toMatch(/takes from and to/u);
    expect(refused([{ collection: "docs", source_kind: "pdf", from: "/", to: "pdf:/" }])).toMatch(/source_kind/u);
    expect(refused([{ ...docs, extra: 1 }])).toMatch(/extra/u);
    expect(refused({})).toMatch(/RAG_SOURCE_MIGRATION_FILE/u);
  });
});

describe("frontmatter", () => {
  it("reads the rag block and gives back the body below it, which alone is indexed", () => {
    const text = "---\nrag:\n  ref: github-issue:example/project#12\n  meta:\n    repo: example/project\n    number: 12\n    state: open\n    created: 2026-01-02T10:00:00Z\n    updated: 2026-01-31T09:30:00Z\n    labels: [bug]\ntitle: kept out\n---\n# The issue\n\nIt breaks.";
    const read = readFrontmatter(text);
    expect(read).toMatchObject({ ok: true, body: "# The issue\n\nIt breaks." });
    if (!read.ok) return;
    // The YAML core schema: a timestamp stays the text it is.
    expect(described(GITHUB_ISSUE, read.description)).toMatchObject({ version: "2026-01-31T09:30:00.000Z", meta: { number: 12, labels: ["bug"], created: "2026-01-02T10:00:00.000Z" } });
  });

  it("takes a byte order mark and Windows line ends, and an empty block", () => {
    expect(readFrontmatter("﻿---\r\nrag:\r\n  ref: url:https://example.org/a\r\n---\r\nbody")).toMatchObject({ ok: true, body: "body" });
    expect(readFrontmatter("---\n---\nbody")).toMatchObject({ ok: false, error: expect.stringContaining("no rag block") });
  });

  it("refuses a file without frontmatter, frontmatter that is not YAML, and a key the block does not have", () => {
    expect(readFrontmatter("# Just a note")).toMatchObject({ ok: false, error: expect.stringContaining("no YAML frontmatter") });
    expect(readFrontmatter("---\nrag: [\n---\n")).toMatchObject({ ok: false, error: expect.stringContaining("not YAML") });
    expect(readFrontmatter("---\nrag:\n  ref: url:https://example.org/a\n  source: x\n---\n")).toMatchObject({ ok: false, error: expect.stringContaining("rag.source") });
  });
});
