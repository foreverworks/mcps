/**
 * The server end to end: the tools called through an in-memory MCP client, the
 * data built from the cut fixtures by the real build code, data.gov.ro and ANAF
 * replaced by fakes (test/harness.ts). Every company in the fixtures is made
 * up; scripts/cut-fixtures.ts says how they were cut from the real files.
 */
import { readFileSync } from "node:fs";

import { checkPolicy } from "@foreverworks/mcp-kit";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { buildDeps } from "../src/composition.js";
import { cuiOf, registrationKey } from "../src/domain/identifiers.js";
import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";
import { type AnafScript, cleanup, connected, FILE_OF, FIXTURES, gate, noAnaf, NOW } from "./harness.js";

/** What the fake ANAF answers in the shared connection; a test sets it and the next one starts from the default. */
let script: AnafScript = noAnaf;
const anaf: AnafScript = { vat: (a) => script.vat(a), bilant: (y, c) => script.bilant(y, c) };
const clockAt = (iso: string): number => Date.parse(iso);

/** A company in ANAF's VAT registry, as ANAF writes it. */
const rawVat = (cui: number, extra: Record<string, unknown> = {}) => ({
  date_generale: {
    cui,
    denumire: "EXAMPLE TRADING SRL",
    nrRegCom: "J40/1/2010",
    cod_CAEN: "6201",
    forma_juridica: "SOCIETATE COMERCIALĂ CU RĂSPUNDERE LIMITATĂ",
    stare_inregistrare: "INREGISTRAT din data 01.03.2015",
    organFiscalCompetent: "Administrația Sector 1",
    statusRO_e_Factura: true,
    data_inreg_Reg_RO_e_Factura: "20.01.2023",
  },
  inregistrare_scop_Tva: { scpTVA: true, perioade_TVA: [{ data_inceput_ScpTVA: "01.03.2015", data_sfarsit_ScpTVA: "", mesaj_ScpTVA: "platitor TVA" }] },
  inregistrare_RTVAI: { statusTvaIncasare: false },
  stare_inactiv: { statusInactivi: false },
  inregistrare_SplitTVA: { statusSplitTVA: false },
  adresa_sediu_social: { sdenumire_Strada: "Str. Exemplului", snumar_Strada: "1", sdenumire_Localitate: "Sector 1 Mun. Bucuresti", sdenumire_Judet: "MUNICIPIUL BUCURESTI" },
  ...extra,
});

/** Fiscal codes with a valid control digit that no fixture company has. */
const unknownCuis = (count: number): number[] => {
  const out: number[] = [];
  for (let n = 4_000_000; out.length < count; n++) {
    try {
      out.push(cuiOf(String(n)));
    } catch {
      // wrong control digit
    }
  }
  return out;
};

/** Every number a response holds, with its path: money must come back as text. */
const numbersIn = (value: unknown, path = ""): string[] => {
  if (typeof value === "number") return [path];
  if (Array.isArray(value)) return value.flatMap((v, i) => numbersIn(v, `${path}[${i}]`));
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => numbersIn(v, `${path}.${k}`));
  return [];
};

const fixtureRows = (name: string): string[][] =>
  readFileSync(new URL(`onrc/${name}`, FIXTURES), "utf8")
    .replace(/^﻿/, "")
    .split("\r\n")
    .filter((l) => l !== "")
    .map((l) => l.split("^"));

type Connection = Awaited<ReturnType<typeof connected>>;
let s: Connection;

beforeAll(async () => {
  s = await connected({ anaf });
});
beforeEach(() => {
  script = noAnaf;
  s.clock.t = NOW;
});
afterAll(async () => {
  await s.settle();
  cleanup();
});

describe("the data", () => {
  it("is built from the newest register snapshot and every year of statements, from data.gov.ro only", () => {
    expect(s.downloaded.length).toBeGreaterThan(0);
    // The older snapshot and the files the fixtures leave out are never downloaded.
    for (const url of s.downloaded) expect(Object.keys(FILE_OF)).toContain(url);
    expect(new Set(s.downloaded).size).toBe(s.downloaded.length);
    expect(s.catalogueAsked.every((q) => q.startsWith("/api/3/action/package_search?"))).toBe(true);
  });

  it("reports what is loaded", async () => {
    const h = await s.call("health");
    expect(h.register).toMatchObject({
      loaded: true,
      snapshot: "2026-11-04",
      dataset: "https://data.gov.ro/dataset/firme-04-11-2026",
      companies: 31,
      people: 55,
      licence: "Creative Commons Attribution 4.0",
      catalogue_checked_at: "2026-12-10T10:00:00.000Z",
    });
    expect(h.register.building).toBeUndefined();
    expect(h.register.last_error).toBeUndefined();
    expect(h.financial_statements).toMatchObject({
      loaded: true,
      years: "2012 to 2025",
      statements: 75,
      licences: "OGL-ROU-1.0; Creative Commons Attribution 4.0",
      newest_year_published: "2026-06-11",
    });
    expect(h.live).toContain("ANAF");
  });

  it("answers every register entry's people and activities as the files list them, whichever form of its number each file writes", async () => {
    const at = (row: readonly string[], i: number): string => row[i] ?? "";
    const keyOf = (reg: string): string => registrationKey(reg) ?? reg;
    const keyed = (rows: string[][]): Map<string, string[][]> => {
      const out = new Map<string, string[][]>();
      for (const row of rows.slice(1)) {
        const key = keyOf(at(row, 0));
        out.set(key, [...(out.get(key) ?? []), row]);
      }
      return out;
    };
    const firms = fixtureRows("od_firme.csv").slice(1);
    const reps = keyed(fixtureRows("od_reprezentanti_legali.csv"));
    const members = keyed(fixtureRows("od_reprezentanti_if.csv"));
    const activities = keyed(fixtureRows("od_caen_autorizat.csv"));
    const branches = keyed(fixtureRows("od_sucursale_alte_state_membre.csv"));
    expect(firms).toHaveLength(31);
    // The files do not always write a company's number the way its own row does.
    const crossForm = firms.filter((f) => [reps, members, activities].some((m) => (m.get(keyOf(at(f, 2))) ?? []).some((r) => at(r, 0) !== at(f, 2))));
    expect(crossForm.length).toBeGreaterThan(3);
    for (const firm of firms) {
      const reg = at(firm, 2);
      const key = keyOf(reg);
      const c = await s.call("company", { company: reg, live: false });
      expect(c.registration).toBe(reg);
      expect(c.people ?? [], reg).toHaveLength((reps.get(key) ?? []).length + (members.get(key) ?? []).length);
      const codes = new Set((activities.get(key) ?? []).map((r) => `${at(r, 1)}:${at(r, 2)}`));
      expect((c.authorised_activities ?? []).map((a: { code: string; version: number }) => `${a.code}:${a.version}`).sort(), reg).toEqual([...codes].sort());
      expect(c.branches_abroad?.length ?? 0, reg).toBe((branches.get(key) ?? []).length);
    }
  });
});

describe("company", () => {
  it("looks a company up by fiscal code, with the register, the activities, the people and every statement", async () => {
    const c = await s.call("company", { company: "32601971", live: false });
    expect(c).toMatchObject({
      name: "PIXEL MEDIA SRL",
      cui: 32601971,
      registration: "J1997023578405",
      euid: "ROONRC.J1997023578405",
      registered_on: "1997-09-06",
      legal_form: "SRL",
      deregistered: false,
      statuses: [{ code: 1048, name: "funcțiune" }],
      main_activity: { code: "6210", from: "the 2025 statement" },
      people: [{ name: "ȘABLONESCU MIRELA", role: "administrator" }],
      sources: { register_snapshot: "2026-11-04" },
    });
    expect(c.authorised_activities).toHaveLength(10);
    expect(c.authorised_activities[0]).toMatchObject({ code: "4619", version: 3, name: "Intermedieri în comerțul cu produse diverse" });
    expect(c.balance_sheets.map((b: { year: number }) => b.year)).toEqual([2012, 2013, 2014, 2015, 2023, 2024, 2025]);
    expect(c.anaf).toBeUndefined();
    expect(c.sources.legend.net_result).toContain("Net result");
  });

  it("finds the same company by either form of its register number, by EUID, and by fiscal code with RO", async () => {
    for (const ref of ["J1997023578405", "j40/23578/1997", "ROONRC.J1997023578405", "RO32601971", " ro 32601971 "]) {
      const c = await s.call("company", { company: ref, live: false });
      expect(c?.name, ref).toBe("PIXEL MEDIA SRL");
    }
    for (const ref of ["J40/1041/2014", "J2014001041407", "ROONRC.J40/1041/2014", "30371710"]) {
      const c = await s.call("company", { company: ref, live: false });
      expect(c?.registration, ref).toBe("J40/1041/2014");
    }
  });

  it("lists the other register entries of a fiscal code and finds each by its own number", async () => {
    const c = await s.call("company", { company: "30371710", live: false });
    expect(c.deregistered).toBe(false);
    expect(c.other_register_entries).toEqual([{ name: "LUMINA SOFT SRL", registration: "J23/1052/2008", deregistered: true }]);
    const twin = await s.call("company", { company: "J23/1052/2008", live: false });
    expect(twin).toMatchObject({ cui: 30371710, deregistered: true });
    expect(twin.statuses.map((x: { code: number }) => x.code).sort()).toEqual([1084, 1097]);
  });

  it("shows the branches abroad of a company that has them", async () => {
    const c = await s.call("company", { company: "40779598", live: false });
    expect(c.branches_abroad.map((b: { country: string }) => b.country)).toEqual(["Cipru", "Finlanda"]);
    expect(c.statuses.map((x: { name: string }) => x.name)).toContain("funcțiune");
    expect(c.balance_sheets.map((b: { kind: string }) => b.kind)).toEqual(Array(3).fill("full or short balance sheet, or annual report"));
  });

  it("answers a family business with its members, and a company with no fiscal code without asking ANAF", async () => {
    const family = await s.call("company", { company: "38549333", live: false });
    expect(family.legal_form).toBe("IF");
    expect(family.people).toEqual([
      { name: "DEMONESCU TUDOR", role: "membru întreprindere familiala" },
      { name: "FICTIVESCU ANA", role: "reprezentant întreprindere familiala" },
      { name: "PROBEANU ANA", role: "membru întreprindere familiala" },
    ]);
    s.anafAsked.length = 0;
    const noCui = await s.call("company", { company: "J52/2196/1993" });
    expect(noCui).toMatchObject({ name: "PUNCT DE LUCRU SRL", registration: "J52/2196/1993", balance_sheets: [] });
    expect(noCui.cui).toBeUndefined();
    expect(s.anafAsked).toEqual([]);
  });

  it("knows a company that only the statements know, and says it is not in the register snapshot", async () => {
    const c = await s.call("company", { company: "41523015", live: false });
    expect(c).toMatchObject({ cui: 41523015, in_register_snapshot: false, main_activity: { code: "0111" } });
    expect(c.balance_sheets).toHaveLength(1);
    expect(c.people).toBeUndefined();
  });

  it("adds today's VAT status from ANAF, asked for the day in Bucharest", async () => {
    script = { ...noAnaf, vat: (asked) => ({ found: asked.map((a) => rawVat(a.cui, { date_generale: { ...rawVat(a.cui).date_generale, cod_CAEN: "6209" } })), notFound: [] }) };
    s.anafAsked.length = 0;
    const c = await s.call("company", { company: "32601971" });
    expect(s.anafAsked).toEqual([{ path: "/api/PlatitorTvaRest/v9/tva", body: [{ cui: 32601971, data: "2026-12-10" }] }]);
    expect(c.anaf).toMatchObject({ cui: 32601971, vatPayer: true, vatPeriods: [{ from: "2015-03-01", note: "platitor TVA" }], eFactura: true, eFacturaSince: "2023-01-20", inactive: false });
    expect(c.main_activity).toMatchObject({ code: "6209", from: "ANAF's registry" });
  });

  it("says when ANAF does not know the code and when ANAF cannot be reached, and answers from the files either way", async () => {
    script = noAnaf;
    const unknown = await s.call("company", { company: "32601971" });
    expect(unknown.anaf).toBe("not in ANAF's VAT payer registry");
    script = { ...noAnaf, vat: () => new Response("busy", { status: 503 }) };
    const down = await s.call("company", { company: "32601971" });
    expect(down.anaf).toBeUndefined();
    expect(down.anaf_unavailable).toContain("ANAF rejected");
    expect(down.name).toBe("PIXEL MEDIA SRL");
    expect(down.balance_sheets).toHaveLength(7);
    script = noAnaf;
  });

  it("reports a company nobody knows, and refuses what is not a code", async () => {
    const [absent] = unknownCuis(1);
    const missing = await s.raw("company", { company: String(absent), live: false });
    expect(missing.isError).toBe(true);
    expect(missing.body.error.kind).toBe("not_found");
    expect(missing.body.error.message).toContain(String(absent));
    expect((await s.raw("company", { company: "J1/1/2001", live: false })).body.error.kind).toBe("not_found");
    const unknownLive = await s.raw("company", { company: String(absent) });
    expect(unknownLive.body.error.kind).toBe("not_found");
    expect(unknownLive.body.error.message).toContain("ANAF");
    // 99999999 fails its control digit
    const bad = await s.raw("company", { company: "99999999" });
    expect(bad.isError).toBe(true);
    expect(bad.body.error).toMatchObject({ kind: "input" });
    expect(bad.body.error.message).toContain("control digit");
    expect((await s.raw("company", { company: "not a company" })).body.error.kind).toBe("input");
  });
});

describe("search_companies", () => {
  const names = (r: { companies: { name: string }[] }): string[] => r.companies.map((c) => c.name);

  it("finds by the words of a name, ignoring diacritics and case, the last word a prefix", async () => {
    for (const q of ["brutaria", "BRUTĂRIA ZOR", "zorile brutaria"]) expect(names(await s.call("search_companies", { name: q })), q).toEqual(["BRUTĂRIA ZORILE SRL"]);
    expect(names(await s.call("search_companies", { name: "soft demo" }))).toEqual(['INFORMATICA "SOFT-DEMO" SRL']);
    const c = (await s.call("search_companies", { name: "brutaria" })).companies[0];
    expect(c).toMatchObject({ cui: 33717100, registration: "J12/2186/2012", legal_form: "SRL", place: "Municipiul Cluj-Napoca, Cluj", status: "funcțiune", main_caen: "4120", main_caen_year: 2025 });
  });

  it("finds by the main CAEN of the newest statement, or by an authorised one", async () => {
    const main = await s.call("search_companies", { caen: "4120" });
    expect(names(main)).toEqual(["BRUTĂRIA ZORILE SRL"]);
    expect(main.note).toContain("newest financial statement");
    expect(names(await s.call("search_companies", { caen: "6210" }))).toEqual(["PIXEL MEDIA SRL"]);
    const authorised = await s.call("search_companies", { caen: "4120", activity: "authorised" });
    expect(names(authorised).sort()).toEqual(["ARGO CONSULT SRL", "ATELIER ȚESUT SRL", "SILVA TRANS SRL"]);
    expect(authorised.note).toBeUndefined();
    expect((await s.call("search_companies", { caen: "6201", activity: "authorised" })).companies).toEqual([]);
  });

  it("finds by county, however it is written, and pages through the answer", async () => {
    const all = names(await s.call("search_companies", { county: "Cluj" }));
    expect(all.sort()).toEqual(["BRUTĂRIA ZORILE SRL", "CARPATICA BUILD SRL", "DUNĂREA TRANSPORT SRL", "SILVA TRANS SRL"]);
    expect(names(await s.call("search_companies", { county: "Județul CLUJ" })).sort()).toEqual(all);
    const first = await s.call("search_companies", { county: "Cluj", limit: 2 });
    const second = await s.call("search_companies", { county: "Cluj", limit: 2, offset: 2 });
    expect(first.more).toBe(true);
    expect(second.more).toBe(false);
    expect([...names(first), ...names(second)].sort()).toEqual(all);
    expect((await s.call("search_companies", { county: "Bucharest" })).companies).toHaveLength(9);
    expect((await s.call("search_companies", { county: "Bucuresti" })).companies).toHaveLength(9);
  });

  it("finds by the start of a locality, as ONRC writes it", async () => {
    expect(names(await s.call("search_companies", { locality: "Cluj-Napoca" }))).toEqual(["BRUTĂRIA ZORILE SRL"]);
    expect(names(await s.call("search_companies", { locality: "Floresti" }))).toEqual(["CARPATICA BUILD SRL"]);
    expect(names(await s.call("search_companies", { locality: "Navodari" }))).toEqual(["CAMPIA VERDE SRL"]);
    expect((await s.call("search_companies", { locality: "Bucuresti" })).companies).toHaveLength(9);
    expect(names(await s.call("search_companies", { locality: "Bucuresti Sectorul 6" })).sort()).toEqual(["ATELIER ȚESUT SRL", "CREDIT SOLARIS IFN SA", "LUMINA SOFT SRL"]);
  });

  it("leaves out struck-off companies unless asked", async () => {
    expect(names(await s.call("search_companies", { county: "Timis" }))).toEqual(["TERRA PROD SRL"]);
    const withStruckOff = await s.call("search_companies", { county: "Timis", include_deregistered: true });
    expect(names(withStruckOff)).toEqual(["TERRA PROD SRL", "VECHIUL ATELIER SRL"]);
    expect(withStruckOff.companies[1].status).toBe("radiată");
    const lumina = await s.call("search_companies", { name: "lumina", include_deregistered: true });
    expect(lumina.companies.map((c: { registration: string }) => c.registration)).toEqual(["J40/1041/2014", "J23/1052/2008"]);
  });

  it("narrows by legal form and combines filters", async () => {
    expect(names(await s.call("search_companies", { legal_form: "if", county: "Mures" }))).toEqual(["DEMONESCU T. TUDOR ÎNTREPRINDERE FAMILIALĂ"]);
    expect(names(await s.call("search_companies", { legal_form: "pfa", name: "fictivescu" }))).toEqual(["FICTIVESCU CARMEN PERSOANĂ FIZICĂ AUTORIZATĂ"]);
    expect(names(await s.call("search_companies", { name: "transport", county: "Cluj" }))).toEqual(["DUNĂREA TRANSPORT SRL"]);
  });

  it("asks for something to search by, and refuses what cannot be searched", async () => {
    expect((await s.call("search_companies", {})).error).toMatchObject({ kind: "input", message: "give a name, a CAEN code, a county or a locality" });
    expect((await s.call("search_companies", { legal_form: "SA" })).error.kind).toBe("input");
    expect((await s.call("search_companies", { name: "---" })).error.message).toContain("no letter or digit");
    const bad = await s.raw("search_companies", { caen: "62" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("a four-digit CAEN class");
    expect((await s.raw("search_companies", { name: "x", limit: 0 })).isError).toBe(true);
    expect((await s.raw("search_companies", { name: "x", limit: 101 })).isError).toBe(true);
    expect((await s.raw("search_companies", { name: "x", offset: -1 })).isError).toBe(true);
  });
});

describe("find_person", () => {
  it("finds the companies a person is in, with the role and where the person lives", async () => {
    const r = await s.call("find_person", { name: "popescu ana" });
    const byCompany = Object.fromEntries(r.people.map((p: { company: { name: string } }) => [p.company.name, p]));
    expect(Object.keys(byCompany).sort()).toEqual(["MODERN HABITAT SRL", "VECHIUL ATELIER SRL", "ZENIT CONSULT SRL"]);
    expect(byCompany["ZENIT CONSULT SRL"]).toEqual({ name: "POPESCU ANA", role: "administrator", lives_in: "Municipiul Cluj-Napoca, Cluj", company: { name: "ZENIT CONSULT SRL", cui: 31858552, registration: "J2025020256004", legal_form: "SRL", deregistered: false } });
    expect(byCompany["MODERN HABITAT SRL"]).toMatchObject({ name: "POPESCU ANA-MARIA", lives_in: "Iaşi, Iaşi" });
    expect(byCompany["VECHIUL ATELIER SRL"]).toMatchObject({ role: "lichidator judiciar", company: { deregistered: true } });
    expect(r.more).toBe(false);
    expect(r.note).toContain("not shareholders");
  });

  it("matches every word in any order, without diacritics, and filters by role and county", async () => {
    const reversed = await s.call("find_person", { name: "ana popescu" });
    expect(reversed.people).toHaveLength(3);
    const sampleanu = await s.call("find_person", { name: "sampleanu", role: "membru" });
    expect(sampleanu.people).toEqual([
      { name: "SAMPLEANU TUDOR", role: "membru întreprindere familiala", company: { name: "SAMPLEANU A. ANA ÎNTREPRINDERE FAMILIALĂ", cui: 38921045, registration: "F15/2302/2021", legal_form: "IF", deregistered: false } },
    ]);
    expect((await s.call("find_person", { name: "popescu", role: "lichid" })).people.map((p: { name: string }) => p.name)).toEqual(["POPESCU ANA"]);
    expect((await s.call("find_person", { name: "ana", county: "Bucuresti" })).people.map((p: { name: string }) => p.name).sort()).toEqual(["POPESCU ANA", "POPESCU ANA-MARIA"]);
    expect((await s.call("find_person", { name: "ana", county: "Iasi" })).people).toEqual([]);
    expect((await s.call("find_person", { name: "popescu ana", limit: 1 })).more).toBe(true);
  });

  it("never gives a birth date or a birth place, in any answer", async () => {
    const births = [...fixtureRows("od_reprezentanti_legali.csv").slice(1).map((r) => [r[3] ?? "", r[4] ?? ""] as const), ...fixtureRows("od_reprezentanti_if.csv").slice(1).map((r) => [r[2] ?? "", r[3] ?? ""] as const)];
    expect(births.length).toBeGreaterThan(30);
    const answers = JSON.stringify([
      await s.call("find_person", { name: "popescu" }),
      await s.call("find_person", { name: "ana" }),
      await s.call("find_person", { name: "demonescu" }),
      ...(await Promise.all(["30371710", "32601971", "40779598", "38549333", "39664462"].map((c) => s.call("company", { company: c, live: false })))),
    ]);
    for (const [date, place] of births) {
      if (date !== "") {
        const [d, m, y] = date.split("/");
        expect(answers).not.toContain(date);
        expect(answers).not.toContain(`${y}-${m}-${d}`);
      }
      if (place !== "") expect(answers).not.toContain(place);
    }
    expect(answers).not.toMatch(/birth|nastere/i);
  });

  it("asks for a name with a letter in it", async () => {
    expect((await s.call("find_person", { name: "---" })).error.kind).toBe("input");
    expect((await s.raw("find_person", { name: "an" })).isError).toBe(true);
  });
});

describe("financials", () => {
  it("gives every year with the exact difference and the percentage against the year before", async () => {
    const f = await s.call("financials", { company: "32601971", live: false });
    expect(f).toMatchObject({ cui: 32601971, name: "PIXEL MEDIA SRL" });
    expect(f.years.map((y: { year: number }) => y.year)).toEqual([2012, 2013, 2014, 2015, 2023, 2024, 2025]);
    const y2025 = f.years.at(-1);
    expect(y2025).toMatchObject({ caen: "6210", turnover: "11979", total_revenue: "11979", equity: "3761", net_profit: "1691", net_loss: "0", net_result: "1691", employees: "0" });
    const yoy = (year: number) => f.year_over_year.find((y: { year: number }) => y.year === year);
    expect(yoy(2013)).toMatchObject({ against: 2012, changes: { total_revenue: { change: "30523", percent: "357.1" }, net_result: { change: "27353", percent: "128.8" }, debts: { change: "-13515", percent: "-41.3" } } });
    // No percentage against a zero.
    expect(yoy(2013).changes.turnover).toEqual({ change: "31645" });
    expect(yoy(2025)).toMatchObject({ against: 2024, changes: { turnover: { change: "9779", percent: "444.5" }, debts: { change: "9255", percent: "1664.6" }, net_result: { change: "667", percent: "65.1" } } });
    // A loss is the negative of its size, and the percentage keeps the sign of the change.
    expect(yoy(2014).changes.net_result).toEqual({ change: "-16319", percent: "-267.1" });
    expect(yoy(2024).changes.debts).toEqual({ change: "555", percent: "55500.0" });
  });

  it("compares a year with the last one it has when the years in between were not filed", async () => {
    const f = await s.call("financials", { company: "32601971", live: false });
    expect(f.year_over_year.find((y: { year: number }) => y.year === 2023)).toMatchObject({ against: 2015, changes: { equity: { change: "-86209", percent: "-98.8" } } });
    const big = await s.call("financials", { company: "40779598", live: false });
    expect(big.year_over_year.map((y: { year: number; against: number }) => [y.year, y.against])).toEqual([
      [2024, 2014],
      [2025, 2024],
    ]);
  });

  it("reads the 2012 to 2016 abridged statements' second 'Pierdere neta' as the gross loss", async () => {
    const f = await s.call("financials", { company: "32601971", live: false, detail: true });
    const y2014 = f.years.find((y: { year: number }) => y.year === 2014);
    expect(y2014).toMatchObject({ gross_profit: "0", gross_loss: "9628", net_profit: "0", net_loss: "10210", net_result: "-10210" });
    expect(y2014.all_values.filter((v: { label: string }) => /^Pierdere ne/.test(v.label))).toHaveLength(2);
    const y2012 = f.years.find((y: { year: number }) => y.year === 2012);
    expect(y2012).toMatchObject({ gross_loss: "20988", net_loss: "21244", net_result: "-21244" });
    // From 2023 the codes moved and the labels still lead.
    const y2025 = f.years.at(-1);
    expect(y2025.all_values.find((v: { code: string }) => v.code === "I13")).toMatchObject({ label: "Cifra de afaceri neta", value: "11979" });
  });

  it("keeps the labels of a filer whose file is in Windows-1250, and the figures of one with no headline of its own", async () => {
    const f = await s.call("financials", { company: "35947369", live: false, detail: true });
    expect(f.years).toHaveLength(1);
    expect(f.years[0].kind).toBe("non-bank lender");
    expect(f.years[0].all_values.find((v: { code: string }) => v.code === "I7")).toEqual({ code: "I7", label: "Părti în cadrul societătilor comerciale legate", value: "810000" });
    expect(f.year_over_year).toEqual([]);
  });

  it("returns money and counts as text, never as numbers", async () => {
    for (const company of ["32601971", "40779598", "35947369", "30371710"]) {
      const f = await s.call("financials", { company, live: false, detail: true });
      expect(numbersIn(f), company).toEqual([".cui", ...f.years.map((_: unknown, i: number) => `.years[${i}].year`), ...f.year_over_year.flatMap((_: unknown, i: number) => [`.year_over_year[${i}].year`, `.year_over_year[${i}].against`])]);
      const c = await s.call("company", { company, live: false });
      expect(numbersIn(c.balance_sheets).filter((p) => !p.endsWith(".year"))).toEqual([]);
    }
  });

  it("shows only the headline figures unless asked for the detail", async () => {
    const plain = await s.call("financials", { company: "30371710", live: false });
    expect(plain.years.some((y: Record<string, unknown>) => "all_values" in y)).toBe(false);
    const detail = await s.call("financials", { company: "30371710", live: false, detail: true });
    expect(detail.years.every((y: { all_values: unknown[] }) => y.all_values.length > 10)).toBe(true);
  });

  it("finds a company by its register number, and says when that entry has no fiscal code", async () => {
    expect((await s.call("financials", { company: "J40/1041/2014", live: false })).cui).toBe(30371710);
    const none = await s.raw("financials", { company: "J52/2196/1993", live: false });
    expect(none.body.error.kind).toBe("not_found");
    expect(none.body.error.message).toContain("no fiscal code");
  });

  it("says when a company filed nothing, and refuses a wrong code", async () => {
    const none = await s.raw("financials", { company: "40407888", live: false });
    expect(none.isError).toBe(true);
    expect(none.body.error.kind).toBe("not_found");
    expect(none.body.error.message).toContain("no financial statement");
    expect((await s.raw("financials", { company: "99999999" })).body.error.kind).toBe("input");
  });

  describe("a year newer than the bulk files, read live from ANAF", () => {
    const sheet = (value: string) =>
      `{"an":2026,"cui":32601971,"deni":"PIXEL MEDIA SRL","caen":6210,"den_caen":"Custom software","i":[` +
      `{"indicator":"I13","val_indicator":${value},"val_den_indicator":"Cifra de afaceri neta"},` +
      `{"indicator":"I18","val_indicator":10,"val_den_indicator":"Profit net"},` +
      `{"indicator":"I19","val_indicator":0,"val_den_indicator":"Pierdere  neta"},` +
      `{"indicator":"I20","val_indicator":3,"val_den_indicator":"Numar mediu de salariati"}]}`;

    it("asks for the year after the newest bulk year once it has ended, and reads its figures exactly", async () => {
      s.clock.t = clockAt("2027-03-01T10:00:00Z");
      script = { ...noAnaf, bilant: () => sheet("9007199254740993") };
      s.anafAsked.length = 0;
      const f = await s.call("financials", { company: "32601971" });
      expect(s.anafAsked.map((a) => a.path)).toEqual(["/bilant?an=2026&cui=32601971"]);
      const live = f.years.at(-1);
      expect(live).toMatchObject({ year: 2026, kind: "read live from ANAF's balance-sheet service", caen: "6210", turnover: "9007199254740993", net_profit: "10", net_loss: "0", net_result: "10", employees: "3" });
      expect(f.sources["2026"]).toBe("https://webservicesp.anaf.ro/bilant");
      expect(f.year_over_year.at(-1)).toMatchObject({
        year: 2026,
        against: 2025,
        changes: { turnover: { change: "9007199254729014", percent: "75191579052750.8" }, net_result: { change: "-1681", percent: "-99.4" }, employees: { change: "3" } },
      });
      expect(numbersIn(f)).not.toContain(".years[7].turnover");
      const c = await s.call("company", { company: "32601971", live: true });
      expect(c.balance_sheets.at(-1)).toMatchObject({ year: 2026, turnover: "9007199254740993" });
      expect(c.main_activity).toMatchObject({ code: "6210", from: "the 2026 statement" });
    });

    it("does not ask when live is off, when no year has ended since the bulk files, or when ANAF has nothing", async () => {
      script = { ...noAnaf, bilant: () => sheet("5") };
      s.anafAsked.length = 0;
      expect((await s.call("financials", { company: "32601971", live: false })).years).toHaveLength(7);
      s.clock.t = clockAt("2026-12-10T10:00:00Z");
      expect((await s.call("financials", { company: "32601971" })).years).toHaveLength(7);
      expect(s.anafAsked).toEqual([]);
      s.clock.t = clockAt("2027-03-01T10:00:00Z");
      script = noAnaf;
      const empty = await s.call("financials", { company: "32601971" });
      expect(empty.years).toHaveLength(7);
      expect(empty.anaf_balance_sheet_unavailable).toBeUndefined();
    });

    it("keeps the bulk years and says what ANAF could not give", async () => {
      s.clock.t = clockAt("2027-03-01T10:00:00Z");
      script = { ...noAnaf, bilant: () => new Response("down", { status: 500 }) };
      const f = await s.call("financials", { company: "32601971" });
      expect(f.years).toHaveLength(7);
      expect(f.anaf_balance_sheet_unavailable).toHaveLength(1);
      expect(f.anaf_balance_sheet_unavailable[0]).toMatch(/^2026: ANAF rejected GET/);
      script = noAnaf;
      s.clock.t = clockAt("2026-12-10T10:00:00Z");
    });
  });
});

describe("vat_status", () => {
  it("reads ANAF's registry live for each code once, with or without RO, and lists the ones it does not know", async () => {
    script = {
      ...noAnaf,
      vat: (asked) => ({
        found: [
          rawVat(asked[0]!.cui),
          rawVat(asked[1]!.cui, {
            stare_inactiv: { statusInactivi: true, dataInactivare: "05.06.2024", dataRadiere: "" },
            inregistrare_RTVAI: { statusTvaIncasare: true },
            inregistrare_SplitTVA: { statusSplitTVA: true },
            inregistrare_scop_Tva: { scpTVA: false, perioade_TVA: [] },
          }),
        ],
        notFound: [asked[2]!.cui],
      }),
    };
    s.anafAsked.length = 0;
    const [a, b, c] = unknownCuis(3);
    const r = await s.call("vat_status", { cuis: [`RO${a}`, String(b), String(a), ` ${c} `] });
    expect(s.anafAsked).toEqual([{ path: "/api/PlatitorTvaRest/v9/tva", body: [a, b, c].map((cui) => ({ cui, data: "2026-12-10" })) }]);
    expect(r.date).toBe("2026-12-10");
    expect(r.not_found).toEqual([c]);
    expect(r.found).toHaveLength(2);
    expect(r.found[0]).toMatchObject({
      cui: a,
      name: "EXAMPLE TRADING SRL",
      registration: "J40/1/2010",
      caen: "6201",
      registrationState: "INREGISTRAT din data 01.03.2015",
      taxOffice: "Administrația Sector 1",
      registeredOffice: "Str. Exemplului, nr. 1, Sector 1 Mun. Bucuresti, MUNICIPIUL BUCURESTI",
      vatPayer: true,
      vatPeriods: [{ from: "2015-03-01", note: "platitor TVA" }],
      vatOnCollection: false,
      splitVat: false,
      inactive: false,
      eFactura: true,
      eFacturaSince: "2023-01-20",
    });
    expect(r.found[1]).toMatchObject({ cui: b, vatPayer: false, vatPeriods: [], vatOnCollection: true, splitVat: true, inactive: true, inactiveSince: "2024-06-05" });
    expect(r.source).toContain("read live");
    script = noAnaf;
  });

  it("answers for the day asked", async () => {
    s.anafAsked.length = 0;
    const [a] = unknownCuis(1);
    const r = await s.call("vat_status", { cuis: [String(a)], date: "2025-01-31" });
    expect(r).toMatchObject({ date: "2025-01-31", found: [], not_found: [a] });
    expect(s.anafAsked[0]!.body).toEqual([{ cui: a, data: "2025-01-31" }]);
  });

  it("takes a hundred codes in one request and no more", async () => {
    const cuis = unknownCuis(101).map(String);
    s.anafAsked.length = 0;
    const r = await s.call("vat_status", { cuis: cuis.slice(0, 100) });
    expect(r.not_found).toHaveLength(100);
    expect(s.anafAsked).toHaveLength(1);
    const over = await s.raw("vat_status", { cuis });
    expect(over.isError).toBe(true);
    expect(over.text).toContain("cuis");
    expect((await s.raw("vat_status", { cuis: [] })).isError).toBe(true);
  });

  it("refuses a wrong code or date before asking ANAF, and reports ANAF's failure", async () => {
    s.anafAsked.length = 0;
    expect((await s.raw("vat_status", { cuis: ["99999999"] })).body.error.kind).toBe("input");
    expect((await s.raw("vat_status", { cuis: ["32601971"], date: "2026-02-30" })).isError).toBe(true);
    expect((await s.raw("vat_status", { cuis: ["32601971"], date: "10.12.2026" })).isError).toBe(true);
    expect(s.anafAsked).toEqual([]);
    script = { ...noAnaf, vat: () => new Response("no", { status: 500 }) };
    const down = await s.raw("vat_status", { cuis: ["32601971"] });
    expect(down.isError).toBe(true);
    expect(down.body.error).toMatchObject({ kind: "api" });
    script = noAnaf;
  });
});

describe("find_caen", () => {
  it("finds a class by the words of its name, without diacritics, or by its code", async () => {
    const byWords = await s.call("find_caen", { query: "brutarie" });
    // "brutarie" is only in group 107's name: its classes answer, in both revisions.
    expect(byWords.classes).toEqual([
      { code: "1071", revision: "Rev. 3 (2025)", name: "Fabricarea pâinii; fabricarea prăjiturilor și a produselor proaspete de patiserie", section: "C" },
      { code: "1071", revision: "Rev. 2 (2008)", name: "Fabricarea pâinii; fabricarea prăjiturilor și a produselor proaspete de patiserie", section: "C" },
    ]);
    const byCode = await s.call("find_caen", { query: "6201" });
    expect(byCode.classes).toEqual([{ code: "6201", revision: "Rev. 2 (2008)", name: "Activități de realizare a soft-ului la comandă (software orientat client)", section: "J" }]);
  });

  it("says when nothing matches, and honours the limit", async () => {
    const none = await s.raw("find_caen", { query: "zzzz" });
    expect(none.body.error).toMatchObject({ kind: "not_found", message: 'no CAEN class matches "zzzz"' });
    expect((await s.call("find_caen", { query: "activitati", limit: 2 })).classes).toHaveLength(2);
    expect((await s.raw("find_caen", { query: "a" })).isError).toBe(true);
  });
});

describe("keeping the data", () => {
  it("looks again without downloading anything while the catalogue has not changed", async () => {
    const t = await connected();
    const before = t.downloaded.length;
    await t.deps.data.refreshNow();
    expect(t.downloaded).toHaveLength(before);
    await t.settle();
  });

  it("rebuilds only the source whose files changed", async () => {
    const t = await connected();
    const first = new Set(t.downloaded);
    t.downloaded.length = 0;
    t.ckan.mf = t.ckan.mf.replaceAll("2026-06-11", "2026-12-09");
    await t.deps.data.refreshNow();
    expect(t.downloaded.length).toBeGreaterThan(0);
    for (const url of t.downloaded) expect(first.has(url)).toBe(true);
    expect(t.downloaded.every((u) => /^mf\//.test(FILE_OF[u]!))).toBe(true);
    const h = await t.call("health");
    expect(h.financial_statements.newest_year_published).toBe("2026-12-09");
    expect(h.register.snapshot).toBe("2026-11-04");
    await t.settle();
  });

  it("keeps answering from the old data when a refresh fails, says why, and recovers", async () => {
    const t = await connected();
    const url = Object.keys(FILE_OF).find((u) => /od_stare_firma/i.test(u))!;
    t.ckan.onrc = t.ckan.onrc.replaceAll("2026-11-06T05:15:47.080679", "2026-12-09T05:15:47.080679");
    t.failing[url] = 503;
    await t.deps.data.refreshNow();
    const h = await t.call("health");
    expect(h.register.loaded).toBe(true);
    expect(h.register.last_error).toContain("503");
    expect(h.register.building).toBeUndefined();
    expect((await t.call("company", { company: "32601971", live: false })).name).toBe("PIXEL MEDIA SRL");
    delete t.failing[url];
    await t.deps.data.refreshNow();
    const ok = await t.call("health");
    expect(ok.register.last_error).toBeUndefined();
    expect((await t.call("company", { company: "J1997023578405", live: false })).name).toBe("PIXEL MEDIA SRL");
    await t.settle();
  });

  it("says so when data.gov.ro's catalogue no longer has what it looks for, and still answers from the other source", async () => {
    const t = await connected({ built: false, ckan: { onrc: JSON.stringify({ success: true, result: { results: [] } }) } });
    await t.deps.data.refreshNow();
    const h = await t.call("health");
    expect(h.register.loaded).toBe(false);
    expect(h.register.last_error).toContain("ONRC");
    expect(h.financial_statements.loaded).toBe(true);
    const search = await t.raw("search_companies", { name: "pixel" });
    expect(search.body.error.kind).toBe("not_ready");
    const c = await t.call("company", { company: "32601971", live: false });
    expect(c).toMatchObject({ cui: 32601971, in_register_snapshot: false });
    expect(c.balance_sheets).toHaveLength(7);
    await t.settle();
  });

  it("tells a caller who comes before the data is built what is happening, and answers by fiscal code from ANAF meanwhile", async () => {
    const hold = gate();
    const t = await connected({ built: false, hold, anaf: { vat: (asked) => ({ found: asked.map((a) => rawVat(a.cui)), notFound: [] }) } });
    await t.call("health");
    await vi.waitFor(async () => expect((await t.call("health")).register.building).toBeDefined());
    const h = await t.call("health");
    expect(h.register.loaded).toBe(false);
    expect(h.register.building).toMatchObject({ stage: "downloading firme-04-11-2026", rows: 0 });
    const byRegistration = await t.raw("company", { company: "J40/1041/2014" });
    expect(byRegistration.isError).toBe(true);
    expect(byRegistration.body.error).toMatchObject({ kind: "not_ready", progress: expect.stringContaining("downloading firme-04-11-2026") });
    const search = await t.raw("search_companies", { name: "pixel" });
    expect(search.body.error.kind).toBe("not_ready");
    expect((await t.raw("find_person", { name: "popescu" })).body.error.kind).toBe("not_ready");
    expect((await t.raw("find_caen", { query: "software" })).body.error.kind).toBe("not_ready");
    expect((await t.raw("financials", { company: "32601971" })).body.error.kind).toBe("not_ready");
    const [cui] = unknownCuis(1);
    const early = await t.call("company", { company: String(cui) });
    expect(early).toMatchObject({ cui, in_register_snapshot: false, anaf: { cui }, sources: { register_snapshot: "still loading" } });
    hold.open();
    await t.settle();
    expect((await t.call("company", { company: "J40/1041/2014", live: false })).name).toBe("LUMINA SOFT SRL");
    expect((await t.call("health")).register.building).toBeUndefined();
  });
});

describe("the tool surface", () => {
  it("lists the same tools and schemas as the snapshot, and classifies each one", async () => {
    const { tools } = await s.client.listTools();
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot("./tools.snapshot.json");
    expect(tools.map((t) => t.name).sort()).toEqual(["company", "financials", "find_caen", "find_person", "health", "search_companies", "vat_status"]);
    expect(() =>
      checkPolicy(
        "romania-companies",
        (server) => {
          const { deps, registry } = buildDeps({ stateDir: "/nonexistent", refresh: false });
          registerAll(server, deps, registry);
        },
        POLICY,
      ),
    ).not.toThrow();
  });
});
