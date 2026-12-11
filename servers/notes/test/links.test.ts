import { describe, expect, it } from "vitest";

import { affectedTexts, extractLinks, resolveLink, resolveLinks, unresolvedOf, type Candidate } from "../src/domain/links.js";

const notes: Candidate[] = [
  { path: "a/boiler.md", name: "Boiler service", stem: "boiler" },
  { path: "z/other.md", name: null, stem: "other" },
  { path: "b/boiler.md", name: null, stem: "boiler" },
  { path: "c/x.md", name: "other", stem: "x" },
];

describe("extracting links", () => {
  it("finds each target once, in order, ignoring the shown text", () => {
    expect(extractLinks("See [[Boiler service]] and [[other|the other one]], again [[Boiler service]].")).toEqual(["Boiler service", "other"]);
  });

  it("trims the target and skips empty ones", () => {
    expect(extractLinks("[[  spaced  ]] [[ ]] [[]] [[|alias]]")).toEqual(["spaced"]);
  });

  it("does not span lines or brackets", () => {
    expect(extractLinks("[[broken\nlink]] [[a [[b]]")).toEqual(["b"]);
  });

  it("finds nothing in text without links, and reads unicode targets", () => {
    expect(extractLinks("no links [single] here")).toEqual([]);
    expect(extractLinks("[[Țara 日本]]")).toEqual(["Țara 日本"]);
  });
});

describe("resolving links", () => {
  it("prefers a note whose name is the target over one whose stem is", () => {
    expect(resolveLink("other", notes)).toBe("c/x.md");
  });

  it("falls back to the file stem, first path winning a tie", () => {
    expect(resolveLink("boiler", notes)).toBe("a/boiler.md");
  });

  it("matches a name exactly, and leaves a target that names nothing null", () => {
    expect(resolveLink("Boiler service", notes)).toBe("a/boiler.md");
    expect(resolveLink("boiler service", notes)).toBeNull();
    expect(resolveLink("nothing", notes)).toBeNull();
  });

  it("resolves a list and names the unresolved ones", () => {
    const resolved = resolveLinks(["boiler", "nothing"], notes);
    expect(resolved).toEqual([{ target: "boiler", path: "a/boiler.md" }, { target: "nothing", path: null }]);
    expect(unresolvedOf(resolved)).toEqual(["nothing"]);
  });
});

describe("which links a change can move", () => {
  const live: Candidate = { path: "n.md", name: "N", stem: "n" };
  it("is nothing for an edit that keeps name and stem", () => {
    expect(affectedTexts(live, { ...live })).toEqual([]);
  });
  it("is the name and stem of a note that appears or goes", () => {
    expect([...affectedTexts(undefined, live)].sort()).toEqual(["N", "n"]);
    expect([...affectedTexts(live, undefined)].sort()).toEqual(["N", "n"]);
  });
  it("is the old and the new names of a note that changes its name", () => {
    expect([...affectedTexts(live, { ...live, name: "M" })].sort()).toEqual(["M", "N", "n"]);
  });
});
