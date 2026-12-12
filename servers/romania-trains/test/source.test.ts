/** What a pointer's source records, and when a later build finds nothing to do. No network. */
import { describe, expect, it } from "vitest";

import { readCatalogue } from "../src/infra/datagov.js";
import { sameSource, sourceOf } from "../src/infra/source.js";

import { CATALOGUE, fake } from "./fixtures.js";

const catalogue = async (changed?: (c: typeof CATALOGUE) => typeof CATALOGUE) => {
  const body = changed?.(structuredClone(CATALOGUE)) ?? CATALOGUE;
  const f = (async () => Response.json(body)) as unknown as typeof globalThis.fetch;
  return readCatalogue("2026-12-14", { fetch: f, sleep: async () => undefined });
};

describe("the source of a snapshot", () => {
  it("lists the files the catalogue offers for the years in force, and every dataset", async () => {
    const source = sourceOf(await catalogue(), Date.UTC(2026, 11, 14), []);
    expect(source.operators).toEqual(["op-gone", "op-one", "op-two"]);
    expect(source.timetables.map((t) => `${t.operator} ${t.name} ${t.modified}`)).toEqual([
      "op-one Mers tren - Operator Unu 2026-2027 2026-12-01T10:00:00",
      "op-two Mers tren - Operator Doi 2025-2026 2025-12-01T10:00:00",
      "op-two Mers tren - Operator Doi 2026-2027 2026-12-01T10:00:00",
    ]);
    expect(source.checked_at).toBe("2026-12-14T00:00:00.000Z");
    expect(source).not.toHaveProperty("failures");
  });

  it("is the same source as the catalogue it was made from, through JSON", async () => {
    const live = JSON.parse(JSON.stringify(sourceOf(await catalogue(), 0, []))) as unknown;
    expect(sameSource(live, await catalogue())).toBe(true);
  });

  it("is not the same when a file changed, a file or an operator came or went, or a file failed", async () => {
    const live = JSON.parse(JSON.stringify(sourceOf(await catalogue(), 0, [])));
    const first = (c: typeof CATALOGUE) => c.result.results[0]!;
    expect(sameSource(live, await catalogue((c) => (first(c).resources[0]!.last_modified = "2026-12-05T10:00:00", c)))).toBe(false);
    expect(sameSource(live, await catalogue((c) => (first(c).resources[0]!.url = "https://data.gov.ro/files/one-2027b.xml", c)))).toBe(false);
    expect(sameSource(live, await catalogue((c) => (c.result.results.pop(), c)))).toBe(false);
    expect(sameSource(live, await catalogue((c) => (first(c).resources.push({ name: "Mers tren - Operator Unu 2027-2028", url: "https://data.gov.ro/files/one-2028.xml", last_modified: "2026-12-10" }), c)))).toBe(false);
    const failed = sourceOf(await catalogue(), 0, [{ operator: { id: "op-one", name: "", licence: "", licenceUrl: undefined, datasetUrl: "" }, resource: "a file", message: "an HTML page" }]);
    expect(sameSource(JSON.parse(JSON.stringify(failed)), await catalogue())).toBe(false);
  });

  it("is never the same as something that is not a source", async () => {
    for (const odd of [undefined, null, "x", {}, { operators: [], timetables: "no" }]) expect(sameSource(odd, await catalogue())).toBe(false);
  });

  it("reads the catalogue without downloading a file", async () => {
    const asked: string[] = [];
    const f = fake(asked);
    await readCatalogue("2026-12-14", { fetch: f, sleep: async () => undefined });
    expect(asked).toEqual(["/api/3/action/package_search"]);
  });
});
