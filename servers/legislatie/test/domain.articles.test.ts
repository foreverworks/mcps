import { describe, expect, it } from "vitest";

import { articleNumber, MAX_SPEC_ITEMS, parseArticleSpec, selectArticles, type SelectionLimits } from "../src/domain/articles.js";
import { articleOf, documentOf, failureOf, parsedFixture } from "./support.js";

describe("articleNumber", () => {
  it.each([
    ["6", "6"],
    ["12", "12"],
    ["6^1", "6^1"],
    ["6¹", "6^1"],
    ["292²", "292^2"],
    ["6 ^ 1", "6^1"],
    ["6^ 12", "6^12"],
    ["art. 6^1", "6^1"],
    ["Art. 6^1", "6^1"],
    ["ART 6^1", "6^1"],
    ["art.6", "6"],
    ["Articolul 211*)", "211"],
    ["Articolul 488^1*)", "488^1"],
    ["Articolul 5**)", "5"],
    ["Articolul 5 *", "5"],
    ["Articolul 6^1", "6^1"],
    ["Articolul 270^2 a)", "270^2a"],
    ["270^2a", "270^2a"],
    ["270² b)", "270^2b"],
    ["articolul 6¹", "6^1"],
    ["Articol 38", "38"],
    ["  Articolul   38  ", "38"],
    ["Articolul 788.", "788"],
    ["1.385", "1385"],
    ["Articolul 2.029^1", "2029^1"],
    ["007", "7"],
    ["0", "0"],
    ["Articolul UNIC", "UNIC"],
    ["unic", "UNIC"],
    ["Articolul I", "I"],
    ["art. IV^1", "IV^1"],
  ])("reads %j as %j", (written, canonical) => {
    expect(articleNumber(written)).toBe(canonical);
  });

  it.each(["", "   ", "art.", "articolul", "abc", "6^", "^1", "6^a", "6 1", "17 a)", "270^2 ab", "270^2 1", "1.38", "12.3456", "6^1^2", "iv", "6-7", "6,7", "Articolul bis", `${"9".repeat(60)}`, "art. 6 alin. (1)"])("does not read %j", (written) => {
    expect(articleNumber(written)).toBeUndefined();
  });

  it("reads back the numbers the parser writes", () => {
    for (const number of ["1", "6^1", "292^3", "UNIC", "II^1", "1385"]) expect(articleNumber(number)).toBe(number);
  });
});

describe("parseArticleSpec", () => {
  it("reads articles and ranges, in the order written", () => {
    expect(parseArticleSpec("38-39, 582, 6^1")).toEqual([
      { kind: "range", from: "38", to: "39" },
      { kind: "one", number: "582" },
      { kind: "one", number: "6^1" },
    ]);
  });

  it("accepts the ways people write a number, and a semicolon or an en dash", () => {
    expect(parseArticleSpec("art. 6¹; Articolul 1.385 – 1.390")).toEqual([
      { kind: "one", number: "6^1" },
      { kind: "range", from: "1385", to: "1390" },
    ]);
    expect(parseArticleSpec("6^1-6^3")).toEqual([{ kind: "range", from: "6^1", to: "6^3" }]);
    expect(parseArticleSpec(" 5 ")).toEqual([{ kind: "one", number: "5" }]);
  });

  it("accepts the largest number of items and refuses one more", () => {
    const items = (count: number) => Array.from({ length: count }, (_, index) => String(index + 1)).join(",");
    expect(parseArticleSpec(items(MAX_SPEC_ITEMS))).toHaveLength(MAX_SPEC_ITEMS);
    const error = failureOf(() => parseArticleSpec(items(MAX_SPEC_ITEMS + 1)));
    expect(error).toMatchObject({ kind: "input" });
    expect(error.message).toContain("at most 50");
  });

  it.each(["", "   ", "1,,2", "1,", ",1", "abc", "1-", "-2", "1-2-3", "1, x", "art. 6 alin. (1)"])("fails with an input error on %j", (spec) => {
    expect(failureOf(() => parseArticleSpec(spec))).toMatchObject({ kind: "input" });
  });

  it("names the item it could not read", () => {
    expect(failureOf(() => parseArticleSpec("12, foo")).message).toContain("foo");
  });
});

describe("selectArticles", () => {
  const civil = parsedFixture("cod-civil-130143", 130143);
  const roomy: SelectionLimits = { neighbours: false, maxArticles: 100, maxChars: 1_000_000, notes: false };
  const numbers = (picked: readonly { readonly article: { readonly number: string } }[]) => picked.map((entry) => entry.article.number);

  it("answers in document order, whatever order the spec asks in, once each", () => {
    const selection = selectArticles(civil, parseArticleSpec("1385, 2, 1, 2, 1-2"), roomy);
    expect(numbers(selection.picked)).toEqual(["1", "2", "1385"]);
    expect(selection.picked.every((entry) => entry.requested && !entry.cut)).toBe(true);
    expect(selection).toMatchObject({ missing: [], truncated: false });
  });

  it("takes a range by position, not by number: every article of the act between the two", () => {
    expect(numbers(selectArticles(civil, parseArticleSpec("385-388"), roomy).picked)).toEqual(["385", "386", "387", "388"]);
    // The fixture holds no article between 2 and 385, so the range is those two.
    expect(numbers(selectArticles(civil, parseArticleSpec("2-385"), roomy).picked)).toEqual(["2", "385"]);
    expect(numbers(selectArticles(civil, parseArticleSpec("788-2029^1"), roomy).picked)).toEqual(["788", "1000", "1385", "2029^1"]);
  });

  it("lists the numbers the act does not have, canonical, once, in the order asked", () => {
    const selection = selectArticles(civil, parseArticleSpec("999, 1, art. 4¹, 999, 3-7"), roomy);
    expect(numbers(selection.picked)).toEqual(["1"]);
    expect(selection.missing).toEqual(["999", "4^1", "3", "7"]);
    expect(selection.truncated).toBe(false);
  });

  it("names an end of a range the act lacks, and keeps the range out", () => {
    const selection = selectArticles(civil, parseArticleSpec("1-9, 385"), roomy);
    expect(selection.missing).toEqual(["9"]);
    expect(numbers(selection.picked)).toEqual(["385"]);
  });

  it("fails with an input error on a range that runs backwards in the act", () => {
    expect(failureOf(() => selectArticles(civil, parseArticleSpec("388-385"), roomy))).toMatchObject({ kind: "input" });
  });

  it("adds the article before and after each requested one, marked as not requested, when asked to", () => {
    const selection = selectArticles(civil, parseArticleSpec("386, 1000"), { ...roomy, neighbours: true });
    expect(selection.picked.map((entry) => `${entry.article.number}${entry.requested ? "*" : ""}`)).toEqual(["385", "386*", "387", "788", "1000*", "1385"]);
  });

  it("does not repeat a neighbour that was asked for, and has no neighbour past the ends of the act", () => {
    const selection = selectArticles(civil, parseArticleSpec("1-2, 2029^1"), { ...roomy, neighbours: true });
    expect(selection.picked.map((entry) => `${entry.article.number}${entry.requested ? "*" : ""}`)).toEqual(["1*", "2*", "385", "1385", "2029^1*"]);
  });

  it("stops at the article limit, truncated, keeping the requested articles it has reached", () => {
    const selection = selectArticles(civil, parseArticleSpec("1, 2, 385, 386"), { ...roomy, maxArticles: 3 });
    expect(numbers(selection.picked)).toEqual(["1", "2", "385"]);
    expect(selection.truncated).toBe(true);
  });

  it("is not truncated when the limit is exactly met", () => {
    const selection = selectArticles(civil, parseArticleSpec("1, 2, 385"), { ...roomy, maxArticles: 3 });
    expect(numbers(selection.picked)).toEqual(["1", "2", "385"]);
    expect(selection.truncated).toBe(false);
  });

  it("stops before the article that would pass the character limit, truncated", () => {
    const doc = documentOf([{ number: "1", text: "a".repeat(40) }, { number: "2", text: "b".repeat(40) }, { number: "3", text: "c".repeat(40) }]);
    const selection = selectArticles(doc, parseArticleSpec("1-3"), { neighbours: false, maxArticles: 10, maxChars: 100, notes: false });
    expect(numbers(selection.picked)).toEqual(["1", "2"]);
    expect(selection).toMatchObject({ truncated: true, missing: [] });
    expect(selection.picked.every((entry) => !entry.cut)).toBe(true);
  });

  it("cuts an article longer than the whole limit at a line boundary, flags it, and is truncated", () => {
    const text = ["(1) " + "x".repeat(30), "(2) " + "y".repeat(30), "(3) " + "z".repeat(30)].join("\n");
    const doc = documentOf([{ number: "7", heading: "Lung", text }, { number: "8", text: "scurt" }]);
    const selection = selectArticles(doc, parseArticleSpec("7, 8"), { neighbours: true, maxArticles: 10, maxChars: 80, notes: false });
    expect(selection.truncated).toBe(true);
    expect(selection.picked).toHaveLength(1);
    const [only] = selection.picked;
    expect(only?.cut).toBe(true);
    expect(only?.requested).toBe(true);
    expect(only?.article.text).toBe(["(1) " + "x".repeat(30), "(2) " + "y".repeat(30)].join("\n"));
    expect(only?.article.heading).toBe("Lung");
    expect(doc.articles[0]?.text).toBe(text);
  });

  it("answers the first line of an article whose first line alone is longer than the limit", () => {
    const doc = documentOf([{ number: "7", text: `${"x".repeat(200)}\nsecond` }]);
    const selection = selectArticles(doc, parseArticleSpec("7"), { neighbours: false, maxArticles: 10, maxChars: 50, notes: false });
    expect(selection.picked[0]).toMatchObject({ cut: true });
    expect(selection.picked[0]?.article.text).toBe("x".repeat(200));
    expect(selection.truncated).toBe(true);
  });

  it("does not cut an article that fits exactly, and leaves a later one that is too long for another request", () => {
    const doc = documentOf([{ number: "1", text: "a".repeat(50) }, { number: "2", text: "b".repeat(500) }]);
    const exact = selectArticles(doc, parseArticleSpec("1"), { neighbours: false, maxArticles: 5, maxChars: 50, notes: false });
    expect(exact.picked[0]?.cut).toBe(false);
    expect(exact.truncated).toBe(false);
    const both = selectArticles(doc, parseArticleSpec("1, 2"), { neighbours: false, maxArticles: 5, maxChars: 100, notes: false });
    expect(numbers(both.picked)).toEqual(["1"]);
    expect(both.truncated).toBe(true);
  });

  it("adds neighbours only while there is room, and none once the selection was cut short", () => {
    const doc = documentOf([{ number: "1", text: "a".repeat(30) }, { number: "2", text: "b".repeat(30) }, { number: "3", text: "c".repeat(30) }, { number: "4", text: "d".repeat(500) }]);
    const roomFor = selectArticles(doc, parseArticleSpec("2"), { neighbours: true, maxArticles: 3, maxChars: 100, notes: false });
    expect(numbers(roomFor.picked)).toEqual(["1", "2", "3"]);
    const noRoom = selectArticles(doc, parseArticleSpec("2"), { neighbours: true, maxArticles: 2, maxChars: 100, notes: false });
    expect(numbers(noRoom.picked)).toEqual(["1", "2"]);
    expect(noRoom.truncated).toBe(false);
    const cut = selectArticles(doc, parseArticleSpec("3, 4"), { neighbours: true, maxArticles: 5, maxChars: 100, notes: false });
    expect(numbers(cut.picked)).toEqual(["3"]);
    expect(cut.truncated).toBe(true);
  });

  it("answers an act's duplicate numbers all, each once", () => {
    const doc = documentOf([{ number: "1" }, { number: "2" }, { number: "1" }]);
    expect(selectArticles(doc, parseArticleSpec("1"), roomy).picked.map((entry) => entry.article.ordinal)).toEqual([0, 2]);
  });

  it("reads the real articles it picks, telling a note the article repeats once", () => {
    const real = articleOf(civil, "1385");
    expect(real.notes).toHaveLength(2);
    expect(real.notes[0]).toBe(real.notes[1]);
    const [picked] = selectArticles(civil, parseArticleSpec("1385"), { ...roomy, notes: true }).picked;
    expect(picked?.article).toEqual({ ...real, notes: [real.notes[0]] });
    const [other] = selectArticles(civil, parseArticleSpec("1"), { ...roomy, notes: true }).picked;
    expect(other?.article).toBe(articleOf(civil, "1"));
  });

  describe("with notes counted", () => {
    const withNotes = (notes: readonly string[]) => documentOf([{ number: "1", text: "t".repeat(40), notes }, { number: "2", text: "u".repeat(40), notes: ["n".repeat(30)] }]);

    it("counts an article's notes against the limit when they are sent, and not when they are not", () => {
      const doc = withNotes(["a".repeat(30), "b".repeat(30)]);
      const spec = parseArticleSpec("1-2");
      const limits = { neighbours: false, maxArticles: 10, maxChars: 100 };
      const sent = selectArticles(doc, spec, { ...limits, notes: true });
      expect(numbers(sent.picked)).toEqual(["1"]);
      expect(sent).toMatchObject({ truncated: true });
      const left = selectArticles(doc, spec, { ...limits, notes: false });
      expect(numbers(left.picked)).toEqual(["1", "2"]);
      expect(left.truncated).toBe(false);
    });

    it("counts a repeated note once, and keeps the first of each in order", () => {
      const doc = withNotes(["x".repeat(30), "y".repeat(30), "x".repeat(30)]);
      const selection = selectArticles(doc, parseArticleSpec("1"), { neighbours: false, maxArticles: 10, maxChars: 100, notes: true });
      expect(selection.truncated).toBe(false);
      expect(selection.picked[0]?.cut).toBe(false);
      expect(selection.picked[0]?.article.notes).toEqual(["x".repeat(30), "y".repeat(30)]);
    });

    it("cuts an article whose notes alone pass the limit: the text whole, the notes that fit, cut true", () => {
      const doc = withNotes(["a".repeat(30), "b".repeat(30), "c".repeat(30)]);
      const selection = selectArticles(doc, parseArticleSpec("1"), { neighbours: false, maxArticles: 10, maxChars: 100, notes: true });
      expect(selection.truncated).toBe(true);
      const [only] = selection.picked;
      expect(only?.cut).toBe(true);
      expect(only?.article.text).toBe("t".repeat(40));
      expect(only?.article.notes).toEqual(["a".repeat(30), "b".repeat(30)]);
    });

    it("counts the notes of a neighbour too", () => {
      const doc = documentOf([{ number: "1", text: "a".repeat(10) }, { number: "2", text: "b".repeat(10) }, { number: "3", text: "c".repeat(10), notes: ["n".repeat(100)] }]);
      const near = selectArticles(doc, parseArticleSpec("2"), { neighbours: true, maxArticles: 5, maxChars: 60, notes: true });
      expect(numbers(near.picked)).toEqual(["1", "2"]);
    });
  });
});
