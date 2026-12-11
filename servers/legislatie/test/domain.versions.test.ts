import { describe, expect, it } from "vitest";

import { versionOn } from "../src/domain/versions.js";
import type { Version } from "../src/domain/types.js";
import { failureOf, parsedFixture } from "./support.js";

const versions: readonly Version[] = [
  { docId: 30, consolidatedOn: "2026-10-25" },
  { docId: 20, consolidatedOn: "2026-10-18" },
  { docId: 10, consolidatedOn: "2016-01-01" },
];

describe("versionOn", () => {
  it("is the newest consolidation on or before the date", () => {
    expect(versionOn(versions, "2026-10-20")).toEqual({ docId: 20, consolidatedOn: "2026-10-18" });
    expect(versionOn(versions, "2030-01-01")).toEqual({ docId: 30, consolidatedOn: "2026-10-25" });
    expect(versionOn(versions, "2020-06-30")).toEqual({ docId: 10, consolidatedOn: "2016-01-01" });
  });

  it("counts the day of a consolidation itself", () => {
    expect(versionOn(versions, "2026-10-18")?.docId).toBe(20);
    expect(versionOn(versions, "2026-10-25")?.docId).toBe(30);
    expect(versionOn(versions, "2016-01-01")?.docId).toBe(10);
  });

  it("is undefined when every consolidation is later, or there is none", () => {
    expect(versionOn(versions, "2015-12-31")).toBeUndefined();
    expect(versionOn([], "2026-01-01")).toBeUndefined();
  });

  it("does not depend on the list being sorted", () => {
    expect(versionOn([...versions].reverse(), "2026-10-20")?.docId).toBe(20);
    expect(versionOn([versions[1]!, versions[2]!, versions[0]!], "2026-10-26")?.docId).toBe(30);
  });

  it("answers from the versions of a parsed page", () => {
    const page = parsedFixture("cod-fiscal-315385", 315385);
    expect(versionOn(page.versions, "2026-10-20")).toEqual({ docId: 314311, consolidatedOn: "2026-10-18" });
    expect(versionOn(page.versions, "2016-01-02")).toEqual({ docId: 171769, consolidatedOn: "2016-01-01" });
    expect(versionOn(page.versions, "2015-12-31")).toBeUndefined();
  });

  it("fails with an input error on a date that is not a calendar date", () => {
    for (const date of ["", "2026-13-01", "2026-02-30", "26-10-20", "20.10.2026", "yesterday"]) expect(failureOf(() => versionOn(versions, date))).toMatchObject({ kind: "input" });
  });
});
