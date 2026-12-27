/** The copy a hosted server answers from: what it gives back, and what it says of what it lacks. */
import { describe, expect, it } from "vitest";

import type { Rows } from "../scripts/dataset.js";
import { actFields, readAct } from "../src/app/usecases/common.js";
import { exportAct } from "../src/app/usecases/exportAct.js";
import { heldCodes } from "../src/app/usecases/heldActs.js";
import { readAnnex } from "../src/app/usecases/readAnnex.js";
import { readArticles } from "../src/app/usecases/readArticles.js";
import { readPoints } from "../src/app/usecases/readPoints.js";
import { asAppError } from "../src/domain/errors.js";
import { disagreements, heldDocument, outlineFrom } from "../src/domain/held.js";
import type { LegalDocument } from "../src/domain/types.js";
import { BUSY, type GateClock, type GateLimits, gateOf } from "../src/infra/heldDocuments.js";
import { ACTS, decree, fiscalFirst, fiscalNow, fiscalThen, heldWorld, normalised, norms, normsThen, NOW, rowsOf } from "./heldFixture.js";

const failure = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (thrown) {
    return asAppError(thrown);
  }
  throw new Error("expected a failure");
};
const ask = (act: string, asOf?: string) => ({ act, asOf, fresh: undefined });

/** The rows with `change` made to one act's newest consolidation. */
const withNewest = (code: string, change: (row: Rows["consolidations"][number]) => Rows["consolidations"][number]): Rows => {
  const rows = rowsOf(ACTS);
  const newest = rows.acts.find((act) => act.code === code)?.consolidation;
  return { ...rows, consolidations: rows.consolidations.map((row) => (row.code === code && row.consolidation === newest ? change(row) : row)) };
};
const FISCAL_LIST = [
  { document_id: 315385, consolidated_on: "2026-10-25" },
  { document_id: 314311, consolidated_on: "2026-10-18" },
  { document_id: 305001, consolidated_on: "2026-01-01" },
];
/** The Codul fiscal with the portal listing exactly these consolidations. */
const fiscalListing = (listed: readonly object[]): Rows => withNewest("cod-fiscal", (row) => ({ ...row, versions: JSON.stringify(listed) }));

describe("the newest text", () => {
  it("is the document the page parser gives, field by field, in the dataset's letters", async () => {
    const { documents } = heldWorld();
    for (const [docId, page] of [[171282, fiscalNow], [174823, norms], [109879, decree]] as const) expect((await documents.read(docId)).doc).toEqual({ ...normalised(page), docId });
  });

  it("reads one range for the act, and none again for a text it kept", async () => {
    const { documents, bucket } = heldWorld();
    await documents.read(171282);
    const reads = bucket.reads.length;
    await documents.read(171282);
    // The pointer, the catalog, the register, the act.
    expect([reads, bucket.reads.length]).toEqual([4, 4]);
  });
});

describe("an earlier text", () => {
  it("has that day's articles, in that day's order, and nothing of a later one", async () => {
    const { documents } = heldWorld();
    const then = await readAct(documents, ask("cod-fiscal", "2026-10-20"));
    expect(then.doc.articles).toEqual(normalised(fiscalThen).articles);
    expect(then.doc).toMatchObject({ docId: 314311, form: { kind: "consolidated", consolidatedOn: "2026-10-18" } });
    const first = await readAct(documents, ask("cod-fiscal", "2026-01-01"));
    expect(first.doc.articles).toEqual(normalised(fiscalFirst).articles);
    expect(first.doc.articles.map((a) => a.number)).not.toContain("8^1");
  });

  it("takes its divisions' names from the newest text and says so", async () => {
    const { documents } = heldWorld();
    const { doc, outlineNote } = await readAct(documents, ask("cod-fiscal", "2026-10-20"));
    const names = new Map(normalised(fiscalNow).outline.map((d) => [d.label, d.name]));
    expect(doc.outline.length).toBeGreaterThan(0);
    expect(doc.outline[0]).toMatchObject({ name: names.get(doc.outline[0]?.label ?? "") });
    expect(outlineNote).toContain("names (and the act's title) of the newest one");
  });

  it("is chosen by its day even when it was recorded under the act's own id", async () => {
    const { documents } = heldWorld(withNewest("norme-cod-fiscal", (row) => ({ ...row, versions: JSON.stringify([{ document_id: 174823, consolidated_on: "2026-03-31" }, { document_id: 306834, consolidated_on: "2026-02-02" }]) })));
    const { doc, note } = await readAct(documents, ask("norme-cod-fiscal", "2026-02-10"));
    expect(doc.points.map((p) => p.text)).toEqual(normalised(normsThen).points.map((p) => p.text));
    expect(note).toContain("shows the act's newest text, not the one of 2026-02-02");
  });

  it("says that the text outside its units is not kept, only when the act has such text", async () => {
    const listing = (rows: Rows) => heldWorld(rows).documents;
    const has = await readAct(listing(withNewest("norme-cod-fiscal", (row) => ({ ...row, versions: JSON.stringify([{ document_id: 174823, consolidated_on: "2026-03-31" }, { document_id: 306834, consolidated_on: "2026-02-02" }]) }))), ask("norme-cod-fiscal", "2026-02-10"));
    expect(has.note).toContain("which is not kept for this date");
    const without = await readAct(listing(withNewest("cod-fiscal", (row) => ({ ...row, preamble: "", versions: JSON.stringify(FISCAL_LIST) }))), ask("cod-fiscal", "2026-10-20"));
    expect(without.note).toBeUndefined();
  });

  it("by its own document id says that a newer one is held", async () => {
    const { documents } = heldWorld(fiscalListing(FISCAL_LIST));
    const { doc, note } = await readAct(documents, ask("305001"));
    expect(doc.articles).toEqual(normalised(fiscalFirst).articles);
    expect(note).toContain("the newest consolidation held is of 2026-10-25");
  });
});

describe("a consolidation the portal lists and the copy lacks", () => {
  const gap = [...FISCAL_LIST, { document_id: 309000, consolidated_on: "2026-06-01" }];

  it("is named with its page, and its changes said to be missing, when as_of falls on it", async () => {
    const { documents } = heldWorld(fiscalListing(gap));
    const { doc, note } = await readAct(documents, ask("cod-fiscal", "2026-07-01"));
    expect(doc.articles).toEqual(normalised(fiscalFirst).articles);
    expect(note).toMatch(/^Text missing: the portal also lists the consolidation of 2026-06-01 \(https:\/\/legislatie\.just\.ro\/Public\/DetaliiDocument\/309000\).*the changes it brought are missing/);
  });

  it("is not mentioned where it does not matter", async () => {
    const { documents } = heldWorld(fiscalListing(gap));
    for (const asOf of ["2026-05-31", "2026-10-18", undefined]) expect((await readAct(documents, ask("cod-fiscal", asOf))).note ?? "", asOf).not.toContain("Text missing");
  });

  it("is named with every read of the newest text when it is newer than all held", async () => {
    const { documents, copy } = heldWorld(fiscalListing([{ document_id: 320000, consolidated_on: "2026-12-20" }, ...FISCAL_LIST]));
    for (const asOf of [undefined, "2026-12-25"]) expect((await readAct(documents, ask("cod-fiscal", asOf))).note, asOf).toContain("Text missing: the portal also lists the consolidation of 2026-12-20");
    expect((await readAct(documents, ask("cod-fiscal", "2026-12-01"))).note ?? "").not.toContain("Text missing");
    expect((await copy.copy()).acts[0]?.listed?.[0]?.consolidatedOn).toBe("2026-12-20");
  });

  it("is a failure, with its page, when nothing before it is held or its own id is asked for", async () => {
    const { documents } = heldWorld(fiscalListing([...FISCAL_LIST, { document_id: 300000, consolidated_on: "2025-06-01" }]));
    expect(await failure(readAct(documents, ask("cod-fiscal", "2025-07-01")))).toMatchObject({ kind: "not_found", message: expect.stringMatching(/2025-06-01.*earliest held is of 2026-01-01.*DetaliiDocument\/300000/) });
    expect(await failure(readAct(documents, ask("300000")))).toMatchObject({ kind: "not_found", message: expect.stringMatching(/consolidated on 2025-06-01, which this copy does not hold.*DetaliiDocument\/300000/) });
    expect(await failure(readAct(documents, ask("cod-fiscal", "2020-01-01")))).toMatchObject({ kind: "not_found", message: expect.stringContaining("the earliest is 2025-06-01") });
  });

  it("cannot be ruled out while the portal's list was not recorded, and the answer says so", async () => {
    const { documents } = heldWorld();
    expect((await readAct(documents, ask("OUG 44/2008"))).note).toMatch(/could not be checked for gaps.*would be missing here/);
  });
});

describe("what the answer says of the copy", () => {
  it("says when it was last compared with the portal long ago, and when that is not known", async () => {
    const days = (n: number) => heldWorld(fiscalListing(FISCAL_LIST), () => NOW + n * 86_400_000).documents;
    expect((await readAct(days(2), ask("cod-fiscal"))).note).toBeUndefined();
    expect((await readAct(days(5), ask("cod-fiscal"))).note).toContain("last compared with the portal on 2026-12-27, 5 days ago");
    const unknown = heldWorld(rowsOf(ACTS.map((act) => ({ ...act, checkedAt: null }))));
    const read = await readAct(unknown.documents, ask("cod-fiscal"));
    expect(read).toMatchObject({ fetchedAt: 0, note: expect.stringContaining("is not recorded") });
  });

  it("names the other documents published under the same number", async () => {
    const { documents } = heldWorld();
    expect((await readAct(documents, ask("OMF 1365/2021"))).note).toContain("Procedura RO e-Factura (omf-1365-2021-procedura)");
  });

  it("says that a text dated in the future is not in force yet", async () => {
    const { documents } = heldWorld(fiscalListing(FISCAL_LIST), () => Date.parse("2026-10-20T12:00:00Z"));
    expect((await readAct(documents, ask("cod-fiscal"))).note).toContain("a day that has not come yet");
    expect((await readAct(documents, ask("cod-fiscal", "2026-10-20"))).doc.docId).toBe(314311);
  });

  it("refuses as_of for an act never consolidated", async () => {
    const { documents } = heldWorld();
    expect(await failure(readAct(documents, ask("109879", "2020-01-01")))).toMatchObject({ kind: "not_found", message: expect.stringContaining("lists no consolidation") });
  });
});

describe("a pack replaced in its slot", () => {
  it("is noticed by the read, which starts again on the new one", async () => {
    const { documents, replace } = heldWorld();
    await documents.read(171282);
    replace(withNewest("norme-cod-fiscal", (row) => ({ ...row, title: "ALT TITLU" })));
    expect((await documents.read(174823)).doc.title).toBe("ALT TITLU");
  });

  it("stops an export whose act was corrected, and lets the others go on", async () => {
    const { documents, replace } = heldWorld();
    const page = (act: string, cursor?: string) => exportAct(documents, { act, cursor, notes: true, asOf: undefined, fresh: undefined });
    const cursorOf = (docId: number, date: string, edition: string | undefined) =>
      Buffer.from(JSON.stringify({ v: 1, b: docId, d: docId, c: date, a: null, s: "articles", i: 1, o: 0, e: edition }), "utf8").toString("base64url");
    const fiscal = cursorOf(171282, "2026-10-25", (await documents.read(171282)).edition);
    const other = cursorOf(91808, "2022-11-26", (await documents.read(91808)).edition);
    expect((await page("cod-fiscal", fiscal)).count).toBeGreaterThan(0);
    replace(rowsOf(ACTS.map((act) => (act.code !== "cod-fiscal" ? act : { ...act, texts: act.texts.map((t) => ({ ...t, doc: { ...t.doc, articles: t.doc.articles.map((a) => ({ ...a, text: `${a.text} corectat` })) } })) }))));
    // A text already in memory is still the old one: another act's read is what finds the pack replaced.
    await documents.read(174823);
    expect(await failure(page("cod-fiscal", fiscal))).toMatchObject({ kind: "input", message: expect.stringContaining("corrected since this export began") });
    expect((await page("oug-44-2008", other)).done).toBe(true);
  });
});

describe("putting an act together", () => {
  const passage = (position: number) => ({ list: "points" as const, position, kind: "text", number: "", label: "", name: "", path: [], text: "t", notes: [] });
  const form = (passages: readonly ReturnType<typeof passage>[]) => ({
    docId: 1,
    title: "ACT",
    form: { kind: "basic" as const },
    versions: [],
    preamble: "",
    divisions: undefined,
    units: [{ kind: "point" as const, number: "1", label: "1.", text: "unu", notes: [], path: [] }],
    passages,
  });

  it("fails on a passage without a place, instead of leaving it out", () => {
    expect(heldDocument(form([passage(0)])).points.map((p) => p.text)).toEqual(["t", "unu"]);
    for (const wrong of [[passage(2)], [passage(0), passage(0)], [passage(-1)]]) expect(() => heldDocument(form(wrong))).toThrow();
  });

  it("draws the divisions the parser found, all but their names and the empty ones", () => {
    const shape = (doc: LegalDocument) => outlineFrom(doc.articles, doc.points, doc.annexes).map(({ label, depth }) => `${depth} ${label}`);
    const real = new Set(normalised(fiscalNow).outline.map(({ label, depth }) => `${depth} ${label}`));
    for (const line of shape(normalised(fiscalNow))) expect(real.has(line), line).toBe(true);
  });

  it("notices divisions that are not the act's", () => {
    const doc = normalised(fiscalNow);
    expect(disagreements({ ...doc, outline: [] }).length).toBeGreaterThan(0);
  });
});

describe("a text whose form is not recorded", () => {
  // omf-1365-2021 is held once, with nothing but its units: it may be a consolidation of 2022-07-15 or the order as
  // published, which the copy files under the order's own date. The Constituția is such a text: filed under
  // 1991-11-21, it is the one republished in 2003.
  it("is never said to be a consolidation: the answer gives the day it is filed under, and says why", async () => {
    const { documents } = heldWorld();
    const r = await readAct(documents, ask("omf-1365-2021"));
    expect(r.doc.form).toEqual({ kind: "unrecorded", dated: "2022-07-15" });
    expect(actFields(r)).toMatchObject({ form: "unrecorded", dated_on: "2022-07-15" });
    expect(actFields(r)).not.toHaveProperty("consolidated_on");
    expect(r.note).toContain("does not record whether it is a consolidation of that day or the act as first published");
  });

  it("is not given for a day, before it or after it, and the refusal names what is held", async () => {
    const { documents } = heldWorld();
    for (const day of ["2000-01-01", "2023-06-01"]) {
      expect(await failure(readAct(documents, ask("omf-1365-2021", day))), day).toMatchObject({
        kind: "not_found",
        message: expect.stringMatching(new RegExp(`no form of .* as of ${day} in this copy.*filed under 2022-07-15.*DetaliiDocument/248301`)),
      });
    }
  });

  it("is not chosen by its day as the oldest of an act's texts, while the portal's list is not recorded", async () => {
    const { documents } = heldWorld(withNewest("cod-fiscal", (row) => ({ ...row, versions: null })));
    expect(await failure(readAct(documents, ask("cod-fiscal", "2026-01-05")))).toMatchObject({ kind: "not_found", message: expect.stringMatching(/earlier than every text of .* this copy records as a consolidation: the earliest is 2026-10-18.*The copy also holds a text filed under 2026-01-01, of unrecorded form/) });
    expect((await readAct(documents, ask("cod-fiscal", "2026-10-20"))).doc.form).toEqual({ kind: "consolidated", consolidatedOn: "2026-10-18" });
    // The read back still finds that text by its own day.
    expect((await documents.at({ act: { docId: 171282, title: "", versions: [] } }, { docId: 305001, consolidatedOn: "2026-01-01" })).doc.form).toEqual({ kind: "unrecorded", dated: "2026-01-01" });
  });

  it("as the text as published, is refused for any day, with or without the portal's list", async () => {
    for (const rows of [rowsOf(ACTS), withNewest("decret-1212-2009", (row) => ({ ...row, versions: null }))]) {
      const { documents } = heldWorld(rows);
      expect((await readAct(documents, ask("109879"))).doc.form).toEqual({ kind: "basic" });
      expect(await failure(readAct(documents, ask("109879", "2020-01-01")))).toMatchObject({ kind: "not_found", message: expect.stringMatching(/no form of .* as of 2020-01-01.*text as first published \(or republished\), filed under 2009-07-17/) });
    }
  });

  it("is listed by codes with its day, not as a consolidation", async () => {
    const { copy } = heldWorld();
    const { codes, note } = await heldCodes(copy);
    expect(codes.find((code) => code.key === "omf-1365-2021")).toMatchObject({ dated_on: "2022-07-15", consolidations: 0 });
    expect(codes.find((code) => code.key === "omf-1365-2021")).not.toHaveProperty("consolidated_on");
    expect(codes.find((code) => code.key === "omf-1365-2021")).not.toHaveProperty("oldest");
    expect(codes.find((code) => code.key === "cod-fiscal")).toMatchObject({ consolidated_on: "2026-10-25", oldest: "2026-01-01" });
    expect(codes.find((code) => code.key === "cod-fiscal")).not.toHaveProperty("dated_on");
    expect(note).toContain("dated_on in place of consolidated_on");
  });
});

describe("a part asked for and not found", () => {
  const base = { neighbours: false, notes: false, fresh: undefined };

  it("carries what the answer would have said of the text read, a missing consolidation included", async () => {
    const { documents } = heldWorld(fiscalListing([{ document_id: 309178, consolidated_on: "2026-04-16" }, ...FISCAL_LIST]));
    const missing = await failure(readArticles(documents, { act: "cod-fiscal", articles: "8^1", asOf: "2026-05-01", ...base }));
    expect(missing).toMatchObject({ kind: "not_found", message: expect.stringMatching(/has no article 8\^1: its articles run from .*\. Text missing: the portal also lists the consolidation of 2026-04-16/) });
  });

  it("says that a preamble not recorded is not recorded, never that the act has none", async () => {
    const { documents } = heldWorld();
    const preamble = await failure(readAnnex(documents, { act: "oug-44-2008", annex: "preamble", division: undefined, offset: 0, notes: false, asOf: undefined, fresh: undefined }));
    expect(preamble?.message).toMatch(/its preamble, if it has one\) is not recorded in this copy\. .*would be missing here/);
    expect(preamble?.message).not.toContain("has no text before");
    const none = await failure(readAnnex(documents, { act: "oug-44-2008", annex: "1", division: undefined, offset: 0, notes: false, asOf: undefined, fresh: undefined }));
    expect(none?.message).toMatch(/has no annexes\. .*would be missing here/);
  });

  it("says that passages not recorded are not recorded, when an act has no points", async () => {
    const { documents } = heldWorld();
    const points = await failure(readPoints(documents, { act: "oug-44-2008", division: undefined, points: "1", article: undefined, notes: false, asOf: undefined, fresh: undefined }));
    expect(points?.message).toMatch(/has no numbered points in this copy, and any text it has outside its articles, points and annexes is not recorded in it.*would be missing here/);
    const article = await failure(readArticles(documents, { act: "oug-44-2008", articles: "9", asOf: undefined, ...base }));
    expect(article?.message).toMatch(/has no article 9: its articles run from 1 to 2\. .*would be missing here/);
  });
});

describe("texts put together at once", () => {
  /** A clock moved by hand: calls that sleep wake, and running tasks beat, only when it is moved. */
  const handClock = () => {
    let at = 0;
    const sleeping: (() => void)[] = [];
    const beats = new Set<() => void>();
    const clock: GateClock = {
      now: () => at,
      sleep: () => new Promise<void>((resolve) => sleeping.push(resolve)),
      beat: (_every, run) => {
        beats.add(run);
        return () => beats.delete(run);
      },
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    /** Moves the clock on; `beat: false` is a task whose call has ended, so its timers no longer run. */
    const advance = async (ms: number, { beat = true } = {}) => {
      at += ms;
      if (beat) for (const run of beats) run();
      for (const wake of sleeping.splice(0)) wake();
      await settle();
    };
    return { clock, sleeping, advance, settle };
  };
  const LIMITS: GateLimits = { width: 1, depth: 2, waitMs: 10_000, pollMs: 10, leaseMs: 30_000, beatMs: 10, silentMs: 100 };
  /** A task that runs until it is let go, and the record of how many ran at once. */
  const tasks = () => {
    const state = { running: 0, most: 0, order: [] as string[], release: new Map<string, () => void>() };
    const task = (name: string) => () =>
      new Promise<string>((resolve) => {
        state.running += 1;
        state.most = Math.max(state.most, state.running);
        state.order.push(name);
        state.release.set(name, () => {
          state.running -= 1;
          resolve(name);
        });
      });
    return { state, task };
  };
  const none = () => undefined;

  it("are put together one at a time, in the order asked, and refused as busy past the queue", async () => {
    const { clock, advance } = handClock();
    const gate = gateOf(LIMITS, clock);
    const { state, task } = tasks();
    const started = ["1", "2", "3"].map((name) => gate(name, none, task(name)));
    expect(await failure(gate("4", none, task("4")))).toEqual({ kind: "api", status: 503, message: BUSY });
    for (const name of ["1", "2", "3"]) {
      await advance(10);
      state.release.get(name)?.();
      await advance(10);
    }
    expect(await Promise.all(started)).toEqual(["1", "2", "3"]);
    expect([state.most, state.order]).toEqual([1, ["1", "2", "3"]]);
    expect(await gate("5", none, async () => "5")).toBe("5");
  });

  it("let a call for a text already asked for wait without a place of its own, and give it the text put together", async () => {
    const { clock, advance } = handClock();
    const gate = gateOf({ ...LIMITS, depth: 1 }, clock);
    const { state, task } = tasks();
    const kept = new Map<string, string>();
    const keeping = (name: string) => async () => {
      const done = await task(name)();
      kept.set(name, `${done} put together`);
      return kept.get(name) ?? done;
    };
    const first = gate("a", () => kept.get("a"), keeping("a"));
    const again = gate("a", () => kept.get("a"), keeping("a"));
    const other = gate("b", () => kept.get("b"), keeping("b"));
    const otherAgain = gate("b", () => kept.get("b"), keeping("b"));
    expect(await failure(gate("c", none, task("c")))).toEqual({ kind: "api", status: 503, message: BUSY });
    await advance(10);
    state.release.get("a")?.();
    await advance(10);
    await advance(10);
    state.release.get("b")?.();
    await advance(10);
    expect(await Promise.all([first, again, other, otherAgain])).toEqual(["a put together", "a put together", "b put together", "b put together"]);
    expect(state.order).toEqual(["a", "b"]);
  });

  it("free the place of a call that ended while it held it, once it is no longer heard from", async () => {
    const { clock, advance } = handClock();
    const gate = gateOf(LIMITS, clock);
    const { state, task } = tasks();
    void gate("gone", none, task("gone"));
    const waiting = gate("next", none, async () => "next");
    let answered = false;
    void waiting.then(() => (answered = true));
    for (let ms = 0; ms < LIMITS.silentMs; ms += 10) await advance(10, { beat: false });
    expect(answered).toBe(false);
    await advance(10, { beat: false });
    await advance(10, { beat: false });
    expect(await waiting).toBe("next");
    expect(state.order).toEqual(["gone"]);
  });

  it("keep the place of a call still putting its text together, until its lease ends", async () => {
    const { clock, advance } = handClock();
    const gate = gateOf({ ...LIMITS, leaseMs: 300, waitMs: 1_000 }, clock);
    const { task } = tasks();
    void gate("slow", none, task("slow"));
    const waiting = gate("next", none, async () => "next");
    let answered = false;
    void waiting.then(() => (answered = true));
    for (let ms = 0; ms < 300; ms += 10) await advance(10);
    expect(answered).toBe(false);
    await advance(10);
    await advance(10);
    expect(await waiting).toBe("next");
  });

  it("pass over a waiting call that ended, and refuse as busy one that waited too long", async () => {
    const { clock, sleeping, advance } = handClock();
    const gate = gateOf({ ...LIMITS, waitMs: 200 }, clock);
    const { state, task } = tasks();
    void gate("held", none, task("held"));
    void gate("gone", none, async () => "gone");
    sleeping.splice(0); // the call waiting first ended: it never looks again
    const late = gate("late", none, async () => "late");
    await advance(10);
    state.release.get("held")?.();
    for (let ms = 0; ms <= LIMITS.silentMs; ms += 10) await advance(10);
    expect(await late).toBe("late");
    void gate("stuck", none, task("stuck"));
    expect(await Promise.all([failure(gate("tired", none, async () => "tired")), (async () => { for (let ms = 0; ms <= 200; ms += 10) await advance(10); })()])).toEqual([{ kind: "api", status: 503, message: BUSY }, undefined]);
  });

  it("share one read when they are the same text", async () => {
    const alone = heldWorld();
    await readAct(alone.documents, ask("cod-fiscal", "2026-10-20"));
    const together = heldWorld();
    const both = await Promise.all([readAct(together.documents, ask("cod-fiscal", "2026-10-20")), readAct(together.documents, ask("cod-fiscal", "2026-10-21"))]);
    expect(both[0].doc).toBe(both[1].doc);
    expect(together.bucket.reads.length).toBe(alone.bucket.reads.length);
  });

  it("all get their answer when many are asked at once", async () => {
    const { documents } = heldWorld();
    const days = ["2026-01-02", "2026-10-19", "2026-10-26", "2026-01-03", "2026-10-20"];
    const read = await Promise.all(days.map((day) => readAct(documents, ask("cod-fiscal", day))));
    expect(read.map((r) => r.doc.docId)).toEqual([305001, 314311, 171282, 305001, 314311]);
  });
});
