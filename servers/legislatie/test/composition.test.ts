import { describe, expect, it } from "vitest";

import { buildApp, DEFAULT_KEEP, portalOptionsFrom } from "../src/composition.js";
import { CIVIL, FETCHED, fakePortal } from "./portalFake.js";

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

  it("refuses a portal address that is not https, and takes one that is", () => {
    expect(() => buildApp({ env: { LEGISLATIE_PORTAL_URL: "http://proxy.example.org" } })).toThrow("LEGISLATIE_PORTAL_URL must be an https address");
    expect(() => buildApp({ env: { LEGISLATIE_PORTAL_URL: "not a url" } })).toThrow("LEGISLATIE_PORTAL_URL");
    expect(() => buildApp({ env: { LEGISLATIE_PORTAL_URL: "https://proxy.example.org/legis/", LEGISLATIE_PORTAL_TOKEN: "t" } })).not.toThrow();
  });

  it("sends a proxy's token only to the proxy, and refuses a token with no proxy address", () => {
    expect(portalOptionsFrom({})).toEqual({});
    expect(portalOptionsFrom({ LEGISLATIE_PORTAL_URL: "https://proxy.example.org/legis/" })).toEqual({ base: "https://proxy.example.org/legis" });
    expect(portalOptionsFrom({ LEGISLATIE_PORTAL_URL: "https://proxy.example.org", LEGISLATIE_PORTAL_TOKEN: " t0ken " })).toEqual({
      base: "https://proxy.example.org",
      headers: { authorization: "Bearer t0ken" },
    });
    expect(() => buildApp({ env: { LEGISLATIE_PORTAL_TOKEN: "t0ken" } })).toThrow("LEGISLATIE_PORTAL_TOKEN is set without LEGISLATIE_PORTAL_URL");
    expect(portalOptionsFrom({ LEGISLATIE_PORTAL_TOKEN: " " })).toEqual({});
  });

  it("treats a blank setting as unset", () => {
    expect(buildApp({ env: { LEGISLATIE_KEEP: " " }, portal }).deps.keep).toBe(DEFAULT_KEEP);
  });

  it("builds documents that read the portal's page and keep it for the freshness it was given", async () => {
    const fake = fakePortal();
    let now = FETCHED;
    const { documents } = buildApp({ env: { LEGISLATIE_FRESH_HOURS: "1" }, portal: fake, now: () => now });
    expect((await documents.read(CIVIL)).doc.title).toContain("CODUL CIVIL");
    await documents.read(CIVIL);
    expect(fake.fetched).toEqual([CIVIL]);
    now += 3_600_001;
    await documents.read(CIVIL);
    expect(fake.fetched).toEqual([CIVIL, CIVIL]);
  });
});
