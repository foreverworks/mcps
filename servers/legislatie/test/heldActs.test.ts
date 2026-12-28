import { describe, expect, it } from "vitest";

import { type HeldAct, placeOf, relatedTo, resolveHeld } from "../src/domain/heldActs.js";
import { referenceOf, sameReference } from "../src/domain/references.js";
import { failureOf } from "./support.js";

const act = (key: string, name: string, number: string, docId: number, more: Partial<HeldAct> = {}): HeldAct => ({ key, name, act: number, docId, checkedAt: null, edition: "e", held: [{ date: "2026-01-01", docId }], ...more });
const acts: readonly HeldAct[] = [
  act("cod-fiscal", "Codul fiscal", "Legea nr. 227/2015", 171282, { title: "CODUL FISCAL din 8 septembrie 2015", held: [{ date: "2026-10-25", docId: 315385 }, { date: "2026-01-01", docId: 305001 }], listed: [{ docId: 315385, consolidatedOn: "2026-10-25" }, { docId: 314311, consolidatedOn: "2026-10-18" }, { docId: 305001, consolidatedOn: "2026-01-01" }] }),
  act("legea-31-1990", "Legea societăților", "Legea nr. 31/1990", 798),
  act("oug-44-2008", "OUG privind PFA", "OUG nr. 44/2008", 91808),
  act("omf-1365-2021", "Ordinul privind procedura RO e-Factura", "OMF nr. 1365/2021", 248301),
  act("omf-1365-2021-procedura", "Procedura RO e-Factura", "OMF nr. 1365/2021, procedura", 257137),
  act("omfp-1802-2014", "Ordinul privind reglementările contabile", "OMFP nr. 1802/2014", 164320),
  act("opanaf-1783-2021", "Ordinul privind SAF-T", "OPANAF nr. 1783/2021", 248326),
  act("opanaf-7015-2024-anexe", "Anexele formularului 212", "OPANAF nr. 7015/2024, anexe", 300080),
  act("norme-cod-fiscal", "Normele metodologice de aplicare a Codului fiscal", "HG nr. 1/2016", 174823),
  act("omfp-1802-2014-reglementari", "Reglementările contabile privind situațiile financiare", "OMFP nr. 1802/2014, reglementări", 314289),
];

describe("referenceOf", () => {
  it("reads one act's citations as one reference, however they are written", () => {
    const same = (texts: readonly string[]): void => {
      const [first, ...rest] = texts.map(referenceOf);
      for (const [index, other] of rest.entries()) expect(first !== undefined && other !== undefined && sameReference(first, other), `${texts[0]} and ${texts[index + 1]}`).toBe(true);
    };
    same(["OUG nr. 44/2008", "OUG 44/2008", "O.U.G. nr. 44/2008", "Ordonanța de urgență nr. 44/2008", "ordonanţa de urgenţă a Guvernului nr. 44 din 16 aprilie 2008", "oug 44 2008"]);
    same(["Legea nr. 31/1990", "legea 31/1990", "L 31/1990", "Legea 31 din 1990", "Legea nr. 31/1990, republicată", "Legea nr. 31/1990 privind societățile"]);
    same(["OPANAF nr. 1783/2021", "Ordinul președintelui ANAF nr. 1783/2021", "Ordinul ANAF 1.783/2021", "O.P.A.N.A.F. 1783/2021"]);
    same(["OMFP nr. 1802/2014", "OMF 1802/2014", "Ordinul ministrului finanțelor publice nr. 1.802/2014"]);
    same(["HG nr. 1/2016", "Hotărârea Guvernului nr. 1/2016"]);
  });

  it("keeps the acts of different issuers apart, and an order of no named issuer from all", () => {
    const of = (text: string) => referenceOf(text) ?? expect.fail(text);
    expect(sameReference(of("Legea 44/2008"), of("OUG 44/2008"))).toBe(false);
    expect(sameReference(of("OG 44/2008"), of("OUG 44/2008"))).toBe(false);
    expect(sameReference(of("Ordinul 1783/2021"), of("Ordinul 1783/2021"))).toBe(false);
    expect(sameReference(of("44/2008"), of("44/2008"))).toBe(false);
  });

  it("is undefined for words that cite nothing", () => {
    for (const text of ["codul fiscal", "Legea din 8 septembrie 2015", "227", "12/12/2015"]) expect(referenceOf(text), text).toBeUndefined();
  });
});

describe("resolveHeld", () => {
  it("takes a key, a name, a title, an alias, a citation, an id and an address", () => {
    for (const words of ["cod-fiscal", "Codul fiscal", "CODUL FISCAL din 8 septembrie 2015", "noul cod fiscal", "Legea 227/2015", "legea nr. 227 din 2015", "171282", "https://legislatie.just.ro/Public/DetaliiDocument/171282"]) {
      expect(resolveHeld(acts, words), words).toBe(171282);
    }
    expect(resolveHeld(acts, "Legea 31/1990")).toBe(798);
    expect(resolveHeld(acts, "315385")).toBe(315385);
  });

  it("tells an order from the documents published under its number", () => {
    expect(resolveHeld(acts, "OMF 1365/2021")).toBe(248301);
    expect(resolveHeld(acts, "OMFP nr. 1365/2021, procedura")).toBe(257137);
    expect(relatedTo(acts, acts[3] as HeldAct).map((other) => other.key)).toEqual(["omf-1365-2021-procedura"]);
    expect(failureOf(() => resolveHeld(acts, "OPANAF 7015/2024"))).toMatchObject({ kind: "input", message: expect.stringContaining("opanaf-7015-2024-anexe") });
  });

  it("asks when the words after a citation name no document held under it, never taking the act in their place", () => {
    expect(failureOf(() => resolveHeld(acts, "Legea 227/2015 normele metodologice"))).toMatchObject({ kind: "input", message: expect.stringMatching(/"normele metodologice".*cod-fiscal.*norme-cod-fiscal/) });
    expect(failureOf(() => resolveHeld(acts, "Legea 227/2015 normele de aplicare, cu modificările ulterioare"))).toMatchObject({ kind: "input", message: expect.stringMatching(/cod-fiscal.*norme-cod-fiscal/) });
    const annex = failureOf(() => resolveHeld(acts, "OMFP 1802/2014, anexa"));
    expect(annex).toMatchObject({ kind: "input", message: expect.stringMatching(/omfp-1802-2014 .*omfp-1802-2014-reglementari/) });
    expect(annex.message).not.toContain("opanaf-7015-2024-anexe");
    // Words that point into the act, or that its own names hold, are the act.
    for (const words of ["Legea 227/2015 privind Codul fiscal", "Legea 227/2015, art. 291", "Legea 227/2015 republicată"]) expect(resolveHeld(acts, words), words).toBe(171282);
    // What a citation says of the act's text, with or without diacritics and commas, and words that only describe it, are the act too.
    for (const words of [
      "Legea nr. 227/2015, cu modificările și completările ulterioare",
      "Legea 227/2015 cu modificarile ulterioare",
      "Legea 227/2015, actualizată",
      "Legea 227/2015 codul fiscal actualizat",
      "Legea 227/2015, republicata, cu completarile ulterioare",
      "Legea 227/2015 privind Codul fiscal, in vigoare",
      "Legea 227/2015 a impozitelor",
    ]) {
      expect(resolveHeld(acts, words), words).toBe(171282);
    }
    expect(resolveHeld(acts, "HG 1/2016 normele metodologice de aplicare a Legii nr. 227/2015")).toBe(resolveHeld(acts, "norme-cod-fiscal"));
    for (const words of ["Codul fiscal cu modificările ulterioare", "Codul fiscal actualizat"]) expect(resolveHeld(acts, words), words).toBe(171282);
    // A document beside the act named by what it is (an order, a decision, a guide, clarifications) is asked about too.
    for (const words of ["Legea 227/2015 ordinul de aplicare", "Legea 227/2015 hotărârea de aplicare", "Legea 227/2015 ghid", "Legea 227/2015 precizări", "OUG 44/2008 ordinul de aplicare"]) {
      expect(failureOf(() => resolveHeld(acts, words)), words).toMatchObject({ kind: "input", message: expect.stringContaining("Pass the key of the one you mean") });
    }
    expect(resolveHeld(acts, "OMFP 1802/2014 reglementari")).toBe(314289);
  });

  it("asks instead of guessing when the issuer is not said", () => {
    for (const words of ["44/2008", "Ordinul 1783/2021", "Decizia 1802/2014"]) {
      expect(failureOf(() => resolveHeld(acts, words)), words).toMatchObject({ kind: "input", message: expect.stringMatching(/oug-44-2008|opanaf-1783-2021|omfp-1802-2014/) });
    }
  });

  it("says what is held when the act is not, never another act", () => {
    for (const words of ["Legea 44/2008", "Legea 1/2000", "codul rutier", "fiscal"]) {
      expect(failureOf(() => resolveHeld(acts, words)), words).toMatchObject({ kind: "not_found", message: expect.stringMatching(/a copy of 10 acts.*codes.*search_acts/) });
    }
    expect(failureOf(() => resolveHeld(acts, " "))).toMatchObject({ kind: "input" });
    expect(failureOf(() => resolveHeld(acts, "https://example.org/Public/DetaliiDocument/1"))).toMatchObject({ kind: "input" });
  });
});

describe("placeOf", () => {
  it("finds the newest text by the act's id, an earlier one by its own, and one that is listed and not held", () => {
    expect(placeOf(acts, 171282)).toMatchObject({ version: { date: "2026-10-25" } });
    expect(placeOf(acts, 305001)).toMatchObject({ version: { date: "2026-01-01" } });
    expect(placeOf(acts, 314311)).toMatchObject({ absent: { consolidatedOn: "2026-10-18" } });
  });

  it("points at the portal's page of a document that is not held", () => {
    expect(failureOf(() => placeOf(acts, 999))).toMatchObject({ kind: "not_found", message: expect.stringContaining("https://legislatie.just.ro/Public/DetaliiDocument/999") });
  });
});
