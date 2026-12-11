/** The codes table and how a caller's words become a document id (src/domain/acts.ts). */
import { describe, expect, it } from "vitest";

import { CODES, foldName, resolveAct } from "../src/domain/acts.js";
import { asAppError } from "../src/domain/errors.js";

const message = (run: () => unknown): string | undefined => {
  try {
    run();
  } catch (thrown) {
    const failure = asAppError(thrown);
    return failure?.kind === "input" ? failure.message : `not an input failure: ${String(thrown)}`;
  }
  return undefined;
};

describe("the codes table", () => {
  it("holds the twelve codes the server names", () => {
    expect(CODES.map((c) => c.key)).toEqual([
      "cod-fiscal",
      "norme-cod-fiscal",
      "cod-procedura-fiscala",
      "cod-civil",
      "cod-procedura-civila",
      "cod-penal",
      "cod-procedura-penala",
      "cod-muncii",
      "cod-administrativ",
      "cod-vamal",
      "cod-insolventei",
      "constitutia",
    ]);
  });

  it("gives every code its own key, document id and aliases", () => {
    expect(new Set(CODES.map((c) => c.key)).size).toBe(CODES.length);
    expect(new Set(CODES.map((c) => c.docId)).size).toBe(CODES.length);
    for (const code of CODES) {
      expect(code.docId, code.key).toBeGreaterThan(0);
      expect(code.name, code.key).not.toBe("");
      expect(code.act, code.key).not.toBe("");
      expect(code.title, code.key).not.toBe("");
      expect(code.aliases.length, code.key).toBeGreaterThan(0);
    }
  });

  it("writes every alias folded, as the type says", () => {
    for (const code of CODES) for (const alias of code.aliases) expect(foldName(alias), `${code.key}: ${alias}`).toBe(alias);
  });

  it("shares no name between two codes: keys, names and aliases all fold apart", () => {
    const owners = new Map<string, string>();
    for (const code of CODES) {
      for (const name of new Set([code.key, code.name, ...code.aliases].map(foldName))) {
        expect(owners.get(name), `"${name}" names both ${owners.get(name)} and ${code.key}`).toBeUndefined();
        owners.set(name, code.key);
      }
    }
  });

  it("answers every one of its own names with its own id", () => {
    for (const code of CODES) for (const name of [code.key, code.name, ...code.aliases]) expect(resolveAct(name), `${code.key}: ${name}`).toBe(code.docId);
  });

  it("knows the ids the portal was read for on 2026-12-11", () => {
    const ids = Object.fromEntries(CODES.map((c) => [c.key, c.docId]));
    expect(ids["cod-fiscal"]).toBe(171282);
    expect(ids["norme-cod-fiscal"]).toBe(174823);
    expect(ids["constitutia"]).toBe(1413);
  });
});

describe("foldName", () => {
  it("drops case, diacritics of both ş and ș kinds, and punctuation", () => {
    expect(foldName("  Codul   de Procedură Fiscală ")).toBe("codul de procedura fiscala");
    expect(foldName("Preşedinte / Președinte")).toBe("presedinte presedinte");
    expect(foldName("OUG 57/2019")).toBe("oug 57 2019");
    expect(foldName("Ţară ţară Țară")).toBe("tara tara tara");
  });
});

describe("resolveAct", () => {
  it("resolves a key, a name and an alias, whatever the case, spacing or diacritics", () => {
    expect(resolveAct("cod-fiscal")).toBe(171282);
    expect(resolveAct("Codul fiscal")).toBe(171282);
    expect(resolveAct("  CF ")).toBe(171282);
    expect(resolveAct("Codul de procedură civilă")).toBe(resolveAct("cod procedura civila"));
    expect(resolveAct("NCPC")).toBe(resolveAct("cpc"));
    expect(resolveAct("Constituţia României")).toBe(1413);
    expect(resolveAct("Constituția României")).toBe(1413);
    expect(resolveAct("OUG 57/2019")).toBe(resolveAct("cod administrativ"));
    expect(resolveAct("Codul insolvenței")).toBe(resolveAct("cod-insolventei"));
  });

  it("takes a bare document id", () => {
    expect(resolveAct("171282")).toBe(171282);
    expect(resolveAct(" 5 ")).toBe(5);
    expect(resolveAct("0000171280")).toBe(171280);
  });

  it("takes a portal address, either page, with or without a scheme, a trailing path or a query", () => {
    expect(resolveAct("https://legislatie.just.ro/Public/DetaliiDocument/171282")).toBe(171282);
    expect(resolveAct("http://legislatie.just.ro/Public/DetaliiDocumentAfis/315385")).toBe(315385);
    expect(resolveAct("https://legislatie.just.ro/Public/DetaliiDocument/171282/")).toBe(171282);
    expect(resolveAct("https://legislatie.just.ro/Public/DetaliiDocument/171282?x=1#art5")).toBe(171282);
    expect(resolveAct("HTTPS://LEGISLATIE.JUST.RO/public/detaliidocument/171282")).toBe(171282);
    expect(resolveAct("legislatie.just.ro/Public/DetaliiDocument/171282")).toBe(171282);
    expect(resolveAct("https://www.legislatie.just.ro/Public/DetaliiDocument/9")).toBe(9);
  });

  it("refuses what it cannot resolve, naming what it accepts", () => {
    for (const input of ["", "   ", "codul pescuitului", "0", "-5", "12.5", "99999999999", "227/2015"]) {
      const said = message(() => resolveAct(input));
      expect(said, input).toContain("give a code's key or name");
      expect(said, input).toContain("cod-fiscal");
      expect(said, input).toContain("document id");
      expect(said, input).toContain("Portal Legislativ address");
    }
  });

  it("refuses an address that is not a document on the portal", () => {
    expect(message(() => resolveAct("https://example.com/Public/DetaliiDocument/1"))).toContain("is not an address on legislatie.just.ro");
    expect(message(() => resolveAct("https://legislatie.just.ro.example.org/Public/DetaliiDocument/1"))).toContain("is not an address on legislatie.just.ro");
    expect(message(() => resolveAct("https://legislatie.just.ro/Public/Search"))).toContain("not the address of a document");
    expect(message(() => resolveAct("https://legislatie.just.ro/Public/DetaliiDocument/abc"))).toContain("not the address of a document");
    expect(message(() => resolveAct("https://legislatie.just.ro/Public/DetaliiDocument/0"))).toContain("not the address of a document");
    expect(message(() => resolveAct("ftp://legislatie.just.ro/Public/DetaliiDocument/1"))).toContain("names no code");
    expect(message(() => resolveAct("https://"))).toContain("is not an address");
  });
});
