import { describe, expect, it, vi } from "vitest";

import { buildApp, DEFAULT_KEEP } from "../src/composition.js";
import { fakePortal } from "./fixtures.js";

// The documents are the portal slice's; here only the settings the root passes to them are looked at.
vi.mock("../src/app/documents.js", () => ({ makeDocuments: (deps: unknown) => ({ read: async () => ({ deps }) }) }));

describe("buildApp", () => {
  const portal = fakePortal();

  it("keeps a parsed page six hours and six pages by default, with an empty environment", () => {
    const { deps } = buildApp({ env: {}, portal });
    expect(deps).toMatchObject({ freshMs: 6 * 3_600_000, keep: DEFAULT_KEEP });
    expect(deps.portal).toBe(portal);
  });

  it("takes the freshness and the number of pages kept from the environment", () => {
    const { deps } = buildApp({ env: { LEGISLATIE_FRESH_HOURS: "0.5", LEGISLATIE_KEEP: "12" }, portal });
    expect(deps).toMatchObject({ freshMs: 1_800_000, keep: 12 });
  });

  it("stops the start, naming the variable, on a setting it cannot use", () => {
    expect(() => buildApp({ env: { LEGISLATIE_KEEP: "0" }, portal })).toThrow("LEGISLATIE_KEEP must be a whole number from 1 to 50");
    expect(() => buildApp({ env: { LEGISLATIE_KEEP: "2.5" }, portal })).toThrow("LEGISLATIE_KEEP");
    expect(() => buildApp({ env: { LEGISLATIE_FRESH_HOURS: "soon" }, portal })).toThrow('LEGISLATIE_FRESH_HOURS must be a number of hours above 0 and up to 720, not "soon"');
    expect(() => buildApp({ env: { LEGISLATIE_FRESH_HOURS: "0" }, portal })).toThrow("LEGISLATIE_FRESH_HOURS");
  });

  it("treats a blank setting as unset", () => {
    expect(buildApp({ env: { LEGISLATIE_KEEP: " " }, portal }).deps.keep).toBe(DEFAULT_KEEP);
  });
});
