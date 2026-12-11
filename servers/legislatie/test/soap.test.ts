/**
 * The SOAP envelopes and the reading of the portal's answers (src/infra/soap.ts),
 * against answers trimmed from real ones (test/fixtures: Text emptied).
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { asAppError } from "../src/domain/errors.js";
import { pageUrl } from "../src/domain/acts.js";
import { faultOf, isTokenFault, issuerOf, parseSearch, parseToken, searchEnvelope, soapAction, tokenEnvelope, yearOf } from "../src/infra/soap.js";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const failureOf = (run: () => unknown) => {
  try {
    run();
  } catch (thrown) {
    return asAppError(thrown);
  }
  return undefined;
};

const record = (fields: Readonly<Record<string, string>>): string =>
  `<a:Legi>${Object.entries(fields)
    .map(([name, value]) => `<a:${name}>${value}</a:${name}>`)
    .join("")}</a:Legi>`;

const answer = (...records: string[]): string =>
  `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><SearchResponse xmlns="http://tempuri.org/"><SearchResult xmlns:a="http://schemas.datacontract.org/2004/07/FreeWebService" xmlns:i="http://www.w3.org/2001/XMLSchema-instance">${records.join("")}</SearchResult></SearchResponse></s:Body></s:Envelope>`;

const ACT = { DataVigoare: "2016-01-01", Emitent: "Parlamentul", LinkHtml: "http://legislatie.just.ro/Public/DetaliiDocument/171280", Numar: "227", Publicatie: "Monitorul Oficial", Text: "", TipAct: "LEGE", Titlu: "   LEGE nr. 227 din 8 septembrie 2015    privind Codul fiscal      EMITENT:        PARLAMENTUL        PUBLICAT ÎN:    MONITORUL OFICIAL nr. 688 din 10 septembrie 2015        " };

describe("envelopes", () => {
  it("asks for a token with an empty GetToken", () => {
    expect(tokenEnvelope()).toBe('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><GetToken xmlns="http://tempuri.org/"/></s:Body></s:Envelope>');
    expect(soapAction("GetToken")).toBe('"http://tempuri.org/IFreeWebService/GetToken"');
    expect(soapAction("Search")).toBe('"http://tempuri.org/IFreeWebService/Search"');
  });

  it("writes the search model in the order WCF reads it, nil where a field is not asked", () => {
    const xml = searchEnvelope({ number: "227", year: 2015, page: 2 }, "TOKEN123");
    expect(xml).toContain("<a:NumarPagina>3</a:NumarPagina><a:RezultatePagina>10</a:RezultatePagina>");
    expect(xml).toContain('<a:SearchAn>2015</a:SearchAn><a:SearchNumar>227</a:SearchNumar><a:SearchText i:nil="true"/><a:SearchTitlu i:nil="true"/>');
    expect(xml).toContain("<tokenKey>TOKEN123</tokenKey>");
    expect(xml).toContain('xmlns:a="http://schemas.datacontract.org/2004/07/FreeWebService"');
  });

  it("escapes what a caller typed", () => {
    const xml = searchEnvelope({ title: 'Legea "A" & <B>', text: "a > b", page: 0 }, "T");
    expect(xml).toContain("<a:SearchTitlu>Legea &quot;A&quot; &amp; &lt;B&gt;</a:SearchTitlu>");
    expect(xml).toContain("<a:SearchText>a &gt; b</a:SearchText>");
    expect(xml).toContain('<a:SearchAn i:nil="true"/>');
  });

  it("asks the portal for pages counted from 1, from a query counted from 0 (the portal answers 0 and 1 alike)", () => {
    expect(searchEnvelope({ title: "a", page: 0 }, "T")).toContain("<a:NumarPagina>1</a:NumarPagina>");
    expect(searchEnvelope({ title: "a", page: 1 }, "T")).toContain("<a:NumarPagina>2</a:NumarPagina>");
  });

  it("never asks for a negative or fractional page", () => {
    expect(searchEnvelope({ page: -3 }, "T")).toContain("<a:NumarPagina>1</a:NumarPagina>");
    expect(searchEnvelope({ page: 1.9 }, "T")).toContain("<a:NumarPagina>2</a:NumarPagina>");
  });
});

describe("parseToken", () => {
  it("reads the token", () => {
    expect(parseToken(fixture("token.xml"))).toBe("FIXTURETOKEN0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
  });

  it("reports an answer with no token as drift", () => {
    expect(failureOf(() => parseToken("<html><body>Maintenance</body></html>"))?.kind).toBe("drift");
    expect(failureOf(() => parseToken(fixture("token.xml").replace(/FIXTURETOKEN\w+/, "")))?.kind).toBe("drift");
  });

  it("reports a fault as an api failure that names it", () => {
    expect(failureOf(() => parseToken(fixture("fault-token.xml")))).toEqual({ kind: "api", status: 500, message: expect.stringContaining("TOKEN INVALID SAU EXPIRAT") });
  });
});

describe("faults", () => {
  it("reads the fault text, only from a SOAP fault", () => {
    expect(faultOf(fixture("fault-token.xml"))).toBe("TOKEN INVALID SAU EXPIRAT! REGENERATI TOKEN");
    expect(faultOf(fixture("token.xml"))).toBeUndefined();
    expect(faultOf("<html>500</html>")).toBeUndefined();
    expect(faultOf(undefined)).toBeUndefined();
    expect(faultOf({ not: "text" })).toBeUndefined();
  });

  it("tells a rejected token from any other fault", () => {
    expect(isTokenFault(fixture("fault-token.xml"))).toBe(true);
    expect(isTokenFault(fixture("fault-token.xml").replace(/TOKEN INVALID SAU EXPIRAT! REGENERATI TOKEN/g, "Eroare interna"))).toBe(false);
    expect(isTokenFault("<html><title>Error</title></html>")).toBe(false);
    expect(isTokenFault(undefined)).toBe(false);
  });
});

describe("parseSearch", () => {
  it("lists the acts of a page, without their text", () => {
    const acts = parseSearch(fixture("search-227-2015.xml"));
    expect(acts).toHaveLength(10);
    const code = acts.find((a) => a.docId === 171280);
    expect(code).toEqual({
      docId: 171280,
      type: "LEGE",
      number: "227",
      title: "LEGE nr. 227 din 8 septembrie 2015 privind Codul fiscal",
      issuer: "Parlamentul",
      publication: "Monitorul Oficial",
      year: 2015,
      inForceFrom: "2016-01-01",
      url: "https://legislatie.just.ro/Public/DetaliiDocument/171280",
    });
    for (const act of acts) expect(Object.keys(act).sort()).toEqual(["docId", "inForceFrom", "issuer", "number", "publication", "title", "type", "url", "year"]);
  });

  it("cuts the issuer and publication lines off the title and collapses its whitespace", () => {
    const acts = parseSearch(fixture("search-227-2015.xml"));
    for (const act of acts) {
      expect(act.title).not.toMatch(/EMITENT|PUBLICAT/);
      expect(act.title).not.toMatch(/\s{2}|^\s|\s$/);
    }
    expect(acts[1]?.title).toBe("HOTĂRÂRE nr. 227 din 2 aprilie 2015 pentru aprobarea Programului de acţiuni pe anul 2015 privind proiectarea şi execuţia lucrărilor de intervenţie pentru reducerea riscului seismic la construcţiile cu destinaţia de locuinţă multietajate, încadrate prin raport de expertiză tehnică în clasa I de risc seismic şi care prezintă pericol public");
  });

  it("puts back the ș and ț the portal replaced with ? in the Emitent, from Titlu", () => {
    const acts = parseSearch(fixture("search-227-2015.xml"));
    expect(acts.map((a) => a.issuer)).toEqual([
      "Preşedintele României",
      "Guvernul",
      "Consiliul Concurenţei",
      "Curtea Constituţională",
      "Parlamentul",
      "Guvernul",
      "Preşedintele României",
      "Parlamentul",
      "Ministerul Finanţelor Publice",
      "Guvernul",
    ]);
    // The fixture really carries the loss: the bytes hold a question mark.
    expect(fixture("search-227-2015.xml")).toContain("<a:Emitent>Pre?edintele României</a:Emitent>");
  });

  it("repairs an issuer that Titlu names at greater length, and one Titlu writes in mixed case", () => {
    const acts = parseSearch(fixture("search-codul-civil.xml"));
    // Titlu spells this one with the comma-below letters, and so does the repaired issuer.
    expect(acts.map((a) => a.issuer)).toContain("Înalta Curte de Casație și Justiție");
    expect(issuerOf("Înalta Curte de Casa?ie ?i Justi?ie", "x EMITENT: ÎNALTA CURTE DE CASAŢIE ŞI JUSTIŢIE - COMPLETUL COMPETENT SĂ JUDECE RECURSUL PUBLICAT ÎN: MO")).toBe("Înalta Curte de Casaţie şi Justiţie");
    expect(issuerOf("Curtea Constitu?ională", "DECIZIE EMITENT      Curtea Constituţională       PUBLICAT ÎN \n\t\t Monitorul Oficial")).toBe("Curtea Constituţională");
  });

  it("keeps the Emitent as sent when Titlu does not name the same issuer, or none", () => {
    expect(issuerOf("Pre?edintele României", "x EMITENT: GUVERNUL PUBLICAT ÎN: MO")).toBe("Pre?edintele României");
    expect(issuerOf("Pre?edintele României", "x with no issuer line")).toBe("Pre?edintele României");
    expect(issuerOf("Guvernul", "x EMITENT: ALTCEVA")).toBe("Guvernul");
    // A letter that differs from what Titlu has at that place is no match.
    expect(issuerOf("Pre?edintele", "x EMITENT: PRIMUL PREŞEDINTE PUBLICAT ÎN:")).toBe("Pre?edintele");
    // A longer word in Titlu is another issuer, not the same one continued.
    expect(issuerOf("Pre?edinte", "x EMITENT: PREŞEDINTELE ROMÂNIEI PUBLICAT ÎN:")).toBe("Pre?edinte");
  });

  it("reads a code published as its own document, number 0, and drops the byte order mark of an old title", () => {
    const acts = parseSearch(fixture("search-codul-civil.xml"));
    const old = acts.find((a) => a.docId === 1);
    expect(old).toMatchObject({ type: "CODUL CIVIL", number: "0", title: "CODUL CIVIL din 26 noiembrie 1864", inForceFrom: "1865-12-01", publication: "Buletinul Oficial" });
    const republished = acts.find((a) => a.docId === 130143);
    expect(republished).toMatchObject({ type: "CODUL CIVIL", number: "0", title: "CODUL CIVIL din 17 iulie 2009 (*republicat*) ( LEGE nr. 287/2009 )" });
  });

  it("reads the title of a record whose labels have no colon", () => {
    const [act] = parseSearch(answer(record({ ...ACT, Titlu: " DECIZIA nr. 62 din 20 aprilie 2026 referitoare la art. 1.381       EMITENT      Înalta Curte de Casație și Justiție       PUBLICAT ÎN \n\t\t\t  Monitorul Oficial nr. 440 din 03 iunie 2019     " })));
    expect(act?.title).toBe("DECIZIA nr. 62 din 20 aprilie 2026 referitoare la art. 1.381");
  });

  it("returns an empty list for a search with no match", () => {
    expect(parseSearch(fixture("search-empty.xml"))).toEqual([]);
  });

  it("decodes entities and character references in the fields it keeps", () => {
    const [act] = parseSearch(answer(record({ ...ACT, TipAct: "ORDONAN&#x21A;&#258;", Titlu: "ORDIN nr. 1 &amp; 2 privind &quot;X&quot;   EMITENT:  A" })));
    expect(act?.type).toBe("ORDONANȚĂ");
    expect(act?.title).toBe('ORDIN nr. 1 & 2 privind "X"');
  });

  it("does not let a self-closing Text or a nil field swallow the next record", () => {
    const first = `<a:Legi><a:DataVigoare i:nil="true"/><a:Emitent>Guvernul</a:Emitent><a:LinkHtml>http://legislatie.just.ro/Public/DetaliiDocument/5</a:LinkHtml><a:Numar>1</a:Numar><a:Publicatie>Monitorul Oficial</a:Publicatie><a:Text i:nil="true"/><a:TipAct>HOTĂRÂRE</a:TipAct><a:Titlu>HOTĂRÂRE nr. 1   EMITENT: GUVERNUL</a:Titlu></a:Legi>`;
    const acts = parseSearch(answer(first, record({ ...ACT, Text: "the whole of the act ".repeat(1000) })));
    expect(acts.map((a) => a.docId)).toEqual([5, 171280]);
    expect(acts[0]?.inForceFrom).toBeUndefined();
  });

  it("reads the id from a DetaliiDocumentAfis link too, and fails when a link holds none", () => {
    const [act] = parseSearch(answer(record({ ...ACT, LinkHtml: "https://legislatie.just.ro/Public/DetaliiDocumentAfis/315385" })));
    expect(act?.docId).toBe(315385);
    expect(failureOf(() => parseSearch(answer(record({ ...ACT, LinkHtml: "http://legislatie.just.ro/" }))))?.kind).toBe("drift");
  });

  it("reports an answer that is not a SearchResponse as drift, and a fault as an api failure", () => {
    expect(failureOf(() => parseSearch("<html><title>Error</title></html>"))?.kind).toBe("drift");
    expect(failureOf(() => parseSearch(fixture("token.xml")))?.kind).toBe("drift");
    expect(failureOf(() => parseSearch(fixture("fault-token.xml")))).toEqual({ kind: "api", status: 500, message: expect.stringContaining("fault") });
  });

  it("ignores a date it cannot read rather than inventing one", () => {
    const [act] = parseSearch(answer(record({ ...ACT, DataVigoare: "0000-00-00T00:00:00" })));
    expect(act?.inForceFrom).toBeUndefined();
    const [dated] = parseSearch(answer(record({ ...ACT, DataVigoare: "2016-01-01T00:00:00" })));
    expect(dated?.inForceFrom).toBe("2016-01-01");
  });

  it("answers in a few milliseconds for megabytes of text, and keeps none of it", () => {
    const big = answer(...Array.from({ length: 10 }, (_, i) => record({ ...ACT, LinkHtml: `http://legislatie.just.ro/Public/DetaliiDocument/${i + 1}`, Text: "Articolul 1 ".repeat(100_000) })));
    expect(big.length).toBeGreaterThan(12_000_000);
    const started = performance.now();
    const acts = parseSearch(big);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(acts).toHaveLength(10);
    expect(JSON.stringify(acts)).not.toContain("Articolul 1 Articolul 1");
  });
});

describe("yearOf", () => {
  it("reads the year from the date a title carries, not from the numbers around it", () => {
    expect(yearOf("LEGE nr. 227 din 8 septembrie 2015 privind Codul fiscal")).toBe(2015);
    expect(yearOf("LEGE nr. 227 din 7 iunie 2006 (*republicată*) privind prevenirea dopajului")).toBe(2006);
    expect(yearOf("CODUL CIVIL din 26 noiembrie 1864")).toBe(1864);
    expect(yearOf("DECIZIE nr. 5 din 1 martie 2016 referitoare la Legea nr. 63/2011")).toBe(2016);
  });

  it("is undefined for a title with no date", () => {
    expect(yearOf("Regulamentul de organizare")).toBeUndefined();
    expect(yearOf("")).toBeUndefined();
  });

  it("is the year of every act of the captured searches, so the year filter can act on all of them", () => {
    for (const name of ["search-227-2015.xml", "search-codul-civil.xml"]) for (const act of parseSearch(fixture(name))) expect(act.year).toBeDefined();
  });
});

describe("pageUrl", () => {
  it("is the canonical page of a document id", () => {
    expect(pageUrl(171282)).toBe("https://legislatie.just.ro/Public/DetaliiDocument/171282");
  });
});
