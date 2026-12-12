import { asAppError, fail, inputError, notFound } from "../../domain/errors.js";
import { companyRefOf, cuiOf } from "../../domain/identifiers.js";
import { fold, ftsQuery } from "../../domain/text.js";
import type { FirmRow, Registry } from "../../infra/registry.js";
import type { Deps, VatRecord } from "../ports.js";
import { fromAnaf, fromBulk, headline, LEGEND, type Statement, yearOverYear } from "./statements.js";

/** Today in Bucharest, YYYY-MM-DD. */
export const today = (deps: Deps): string => new Intl.DateTimeFormat("en-CA", { timeZone: deps.timeZone }).format(new Date(deps.now()));

const notReady = async (deps: Deps): Promise<never> => {
  const b = (await deps.data.status()).onrc.building;
  return fail({ kind: "not_ready", message: "the trade register snapshot is still being downloaded and indexed", ...(b !== undefined ? { progress: `${b.stage}: ${b.rows} rows` } : {}) });
};

const addressOf = (f: FirmRow): string | undefined => {
  const parts = [
    f.street,
    f.street_no ? `nr. ${f.street_no}` : null,
    f.block ? `bl. ${f.block}` : null,
    f.staircase ? `sc. ${f.staircase}` : null,
    f.floor ? `et. ${f.floor}` : null,
    f.apartment ? `ap. ${f.apartment}` : null,
    f.address_extra,
    f.locality,
    f.county,
    f.postal_code ? `cod ${f.postal_code}` : null,
    f.country && fold(f.country) !== "romania" ? f.country : null,
  ].filter((p): p is string => p !== null && p !== "");
  return parts.length > 0 ? parts.join(", ") : undefined;
};

const statusesOf = (names: ReadonlyMap<number, string>, f: { statuses: string | null }): { code: number; name: string }[] => {
  return (f.statuses ?? "")
    .split(",")
    .filter((c) => c !== "")
    .map((c) => ({ code: Number(c), name: names.get(Number(c)) ?? "unknown status code" }));
};

const activitiesOf = async (registry: Registry, f: FirmRow): Promise<{ code: string; version?: number; name?: string }[]> => {
  const wanted = (f.activities ?? "")
    .split(",")
    .filter((a) => a !== "")
    .map((a) => {
      const [code = "", v = ""] = a.split(":");
      return { code, version: v === "" ? undefined : Number(v) };
    });
  const names = await registry.caenNames(wanted);
  return wanted.map(({ code, version }, i) => {
    const named = names[i];
    return { code, ...(version !== undefined ? { version } : {}), ...(named !== undefined ? { name: named.name } : {}) };
  });
};

/**
 * A main activity code's name. Statements before 2025 use CAEN Rev. 2. From the
 * 2025 statements on, and in ANAF's registry, a code may be Rev. 2 or Rev. 3
 * (the 2025 files hold both: 6201, Rev. 2's software, beside 6210, Rev. 3's);
 * a code that exists in one revision only, or means the same in both, is
 * named, and one that means different things in each is given both names.
 */
const mainCaenName = async (registry: Registry, code: string, statementYear: number | undefined): Promise<{ name: string; revision: string } | undefined> => {
  const [rev2, rev3] = await registry.caenNames([{ code, version: 2 }, { code, version: 3 }]);
  const two = rev2?.version === 2 ? rev2 : undefined;
  const three = rev3?.version === 3 ? rev3 : undefined;
  if (statementYear !== undefined && statementYear < 2025) return two !== undefined ? { name: two.name, revision: "Rev. 2" } : undefined;
  if (two !== undefined && three !== undefined && fold(two.name) !== fold(three.name)) return { name: `${three.name} (Rev. 3), or ${two.name} (Rev. 2)`, revision: "Rev. 3 or Rev. 2" };
  if (three !== undefined) return { name: three.name, revision: two !== undefined ? "Rev. 2 and Rev. 3" : "Rev. 3" };
  return two !== undefined ? { name: two.name, revision: "Rev. 2" } : undefined;
};

/** One statement per year: the Ministry's file over ANAF's live answer, and of two kinds the one with more values. */
const onePerYear = (statements: readonly Statement[]): Statement[] => {
  const byYear = new Map<number, Statement>();
  for (const s of statements) {
    const held = byYear.get(s.year);
    if (held === undefined || (held.kind === "ANAF" && s.kind !== "ANAF") || (held.kind !== "ANAF" && s.kind !== "ANAF" && s.values.length > held.values.length)) byYear.set(s.year, s);
  }
  return [...byYear.values()].sort((a, b) => a.year - b.year);
};

const vatOf = async (deps: Deps, cui: number): Promise<{ record?: VatRecord; unavailable?: string; notFound?: true }> => {
  try {
    const answer = await deps.anaf.vat([cui], today(deps));
    const record = answer.found.find((r) => r.cui === cui);
    return record !== undefined ? { record } : { notFound: true };
  } catch (thrown) {
    const error = asAppError(thrown);
    if (error === undefined) throw thrown;
    return { unavailable: error.message };
  }
};

/**
 * The years to ask ANAF for: those after the newest year the bulk files hold,
 * up to last year, at most `max`; a statement for year N is filed in N+1.
 */
const liveYears = async (deps: Deps, registry: Registry, held: readonly number[], max: number): Promise<number[]> => {
  const newestBulk = Math.max(0, ...(await registry.statementYears()).map((s) => s.year));
  const lastYear = Number(today(deps).slice(0, 4)) - 1;
  const out: number[] = [];
  for (let y = lastYear; y > newestBulk && out.length < max; y--) if (!held.includes(y)) out.push(y);
  return out;
};

const statementsOf = async (deps: Deps, registry: Registry, cui: number, live: boolean): Promise<{ statements: Statement[]; liveErrors: string[] }> => {
  const bulk = (await registry.statements(cui)).map(fromBulk);
  const liveErrors: string[] = [];
  const fetched: Statement[] = [];
  if (live) {
    for (const year of await liveYears(deps, registry, bulk.map((s) => s.year), 2)) {
      try {
        const sheet = await deps.anaf.balanceSheet(cui, year);
        if (sheet !== undefined) fetched.push(fromAnaf(sheet));
      } catch (thrown) {
        const error = asAppError(thrown);
        if (error === undefined) throw thrown;
        liveErrors.push(`${year}: ${error.message}`);
      }
    }
  }
  return { statements: onePerYear([...bulk, ...fetched]), liveErrors };
};

const firmsOf = async (deps: Deps, registry: Registry, ref: string): Promise<{ firms: FirmRow[]; cui?: number }> => {
  const parsed = companyRefOf(ref);
  if (parsed.kind === "cui") return { firms: await registry.firmsByCui(parsed.cui), cui: parsed.cui };
  if (!deps.data.has("onrc")) await notReady(deps);
  const firms = await registry.firmsByKey(parsed.key);
  const cui = firms.find((f) => f.cui !== null)?.cui ?? undefined;
  return { firms, ...(cui !== undefined ? { cui } : {}) };
};

const identity = (names: ReadonlyMap<number, string>, f: FirmRow) => ({
  name: f.name,
  ...(f.cui !== null ? { cui: f.cui } : {}),
  registration: f.reg,
  ...(f.euid ? { euid: f.euid } : {}),
  ...(f.reg_date ? { registered_on: f.reg_date } : {}),
  ...(f.form ? { legal_form: f.form } : {}),
  ...(addressOf(f) !== undefined ? { address: addressOf(f) } : {}),
  ...(f.web ? { website: f.web } : {}),
  ...(f.parent_country ? { parent_company_country: f.parent_country } : {}),
  deregistered: f.deregistered === 1,
  statuses: statusesOf(names, f),
});

export const company = async (deps: Deps, registry: Registry, args: { readonly company: string; readonly live: boolean }) => {
  const { firms, cui } = await firmsOf(deps, registry, args.company);
  const [vat, history] = await Promise.all([
    args.live && cui !== undefined ? vatOf(deps, cui) : Promise.resolve(undefined),
    cui !== undefined ? statementsOf(deps, registry, cui, args.live) : Promise.resolve({ statements: [] as Statement[], liveErrors: [] as string[] }),
  ]);
  const firm = firms[0];
  if (firm === undefined && vat?.record === undefined && history.statements.length === 0) {
    if (!deps.data.has("onrc")) await notReady(deps);
    return fail(notFound(`no company with ${cui !== undefined ? `fiscal code ${cui}` : `register number ${args.company}`} in the register snapshot${args.live ? ", ANAF's registry" : ""} or the financial statements`));
  }
  const latest = history.statements.at(-1);
  const mainCaen = vat?.record?.caen ?? latest?.caen;
  const mainName = mainCaen !== undefined ? await mainCaenName(registry, mainCaen, vat?.record?.caen !== undefined ? undefined : latest?.year) : undefined;
  const snapshot = (await deps.data.status()).onrc.meta;
  const [names, activities, people, branches] =
    firm !== undefined ? await Promise.all([registry.statusNames(), activitiesOf(registry, firm), registry.peopleOf(firm.reg_key), registry.branchesOf(firm.reg_key)]) : [undefined, undefined, undefined, undefined];
  return {
    ...(firm !== undefined && names !== undefined ? identity(names, firm) : { name: vat?.record?.name ?? "", ...(cui !== undefined ? { cui } : {}), in_register_snapshot: false }),
    ...(mainCaen !== undefined
      ? { main_activity: { code: mainCaen, ...(mainName !== undefined ? { name: mainName.name, revision: mainName.revision } : {}), from: vat?.record?.caen !== undefined ? "ANAF's registry" : `the ${latest?.year} statement` } }
      : {}),
    ...(activities !== undefined ? { authorised_activities: activities } : {}),
    ...(people !== undefined
      ? {
          people: people.map((p) => ({
            name: p.name,
            ...(p.role ? { role: p.role } : {}),
            ...(p.locality || p.county ? { lives_in: [p.locality, p.county, p.country && fold(p.country) !== "romania" ? p.country : null].filter(Boolean).join(", ") } : {}),
          })),
        }
      : {}),
    ...(branches !== undefined && branches.length > 0 ? { branches_abroad: branches } : {}),
    ...(vat?.record !== undefined ? { anaf: vat.record } : vat?.unavailable !== undefined ? { anaf_unavailable: vat.unavailable } : vat?.notFound ? { anaf: "not in ANAF's VAT payer registry" } : {}),
    balance_sheets: history.statements.map((s) => ({ year: s.year, kind: s.kindName, ...(s.caen !== undefined ? { caen: s.caen } : {}), ...headline(s) })),
    ...(history.liveErrors.length > 0 ? { anaf_balance_sheet_unavailable: history.liveErrors } : {}),
    ...(firms.length > 1 ? { other_register_entries: firms.slice(1).map((f) => ({ name: f.name, registration: f.reg, deregistered: f.deregistered === 1 })) } : {}),
    sources: {
      ...(snapshot !== undefined ? { register_snapshot: snapshot["as_of"] } : { register_snapshot: "still loading" }),
      money: "whole lei (RON), as published; employees are people",
      legend: LEGEND,
    },
  };
};

export const financials = async (deps: Deps, registry: Registry, args: { readonly company: string; readonly live: boolean; readonly detail: boolean }) => {
  const parsed = companyRefOf(args.company);
  const cui = parsed.kind === "cui" ? parsed.cui : ((await firmsOf(deps, registry, args.company)).cui ?? fail(notFound(`the register entry ${args.company} has no fiscal code to read statements by`)));
  const { statements, liveErrors } = await statementsOf(deps, registry, cui, args.live);
  if (statements.length === 0) {
    if (!deps.data.has("mf")) return fail({ kind: "not_ready", message: "the financial statements are still being downloaded and indexed" });
    return fail(notFound(`no financial statement for fiscal code ${cui}: companies that never filed, and those exempt (sole traders, most non-profits before 2017), have none`));
  }
  return {
    cui,
    name: (await registry.firmsByCui(cui))[0]?.name,
    years: statements.map((s) => ({
      year: s.year,
      kind: s.kindName,
      ...(s.caen !== undefined ? { caen: s.caen } : {}),
      ...headline(s),
      ...(args.detail ? { all_values: s.values.map((v) => ({ code: v.code, label: v.label, value: v.value })) } : {}),
    })),
    year_over_year: yearOverYear(statements),
    ...(liveErrors.length > 0 ? { anaf_balance_sheet_unavailable: liveErrors } : {}),
    sources: Object.fromEntries(statements.map((s) => [String(s.year), s.source])),
    money: "whole lei (RON), as published; differences exact, percentages against the earlier year, one decimal",
    legend: LEGEND,
  };
};

export const searchCompanies = async (
  deps: Deps,
  registry: Registry,
  args: { readonly name?: string; readonly caen?: string; readonly activity: "main" | "authorised"; readonly county?: string; readonly locality?: string; readonly legal_form?: string; readonly include_deregistered: boolean; readonly limit: number; readonly offset: number },
) => {
  const match = args.name !== undefined ? ftsQuery(args.name) : undefined;
  if (args.name !== undefined && match === undefined) return fail(inputError("the name has no letter or digit to search for"));
  if (match === undefined && args.caen === undefined && args.county === undefined && args.locality === undefined) return fail(inputError("give a name, a CAEN code, a county or a locality"));
  if (!deps.data.has("onrc")) await notReady(deps);
  const county = args.county !== undefined ? fold(args.county).replace(/^(judetul|jud\.?|municipiul) /, "") : undefined;
  const rows = await registry.searchFirms({
    ...(match !== undefined ? { match } : {}),
    ...(args.caen !== undefined ? { caen: args.caen } : {}),
    activity: args.activity,
    ...(county !== undefined ? { county: county === "bucharest" ? "bucuresti" : county } : {}),
    ...(args.locality !== undefined ? { locality: fold(args.locality) } : {}),
    ...(args.legal_form !== undefined ? { form: args.legal_form.toUpperCase() } : {}),
    includeDeregistered: args.include_deregistered,
    limit: args.limit + 1,
    offset: args.offset,
  });
  const names = await registry.statusNames();
  return {
    companies: rows.slice(0, args.limit).map((r) => ({
      name: r.name,
      ...(r.cui !== null ? { cui: r.cui } : {}),
      registration: r.reg,
      ...(r.reg_date ? { registered_on: r.reg_date } : {}),
      ...(r.form ? { legal_form: r.form } : {}),
      ...(r.locality || r.county ? { place: [r.locality, r.county].filter(Boolean).join(", ") } : {}),
      status: (r.statuses ?? "").split(",").filter(Boolean).map((c) => names.get(Number(c)) ?? c).join("; ") || "no status recorded",
      ...(r.main_caen !== null ? { main_caen: r.main_caen, main_caen_year: r.main_year } : {}),
    })),
    more: rows.length > args.limit,
    ...(args.caen !== undefined && args.activity === "main" ? { note: "main activity is the CAEN code of the company's newest financial statement; statements for 2025 use Rev. 2 or Rev. 3 codes, so search both (find_caen gives each revision's code)" } : {}),
  };
};

export const findPeople = async (deps: Deps, registry: Registry, args: { readonly name: string; readonly role?: string; readonly county?: string; readonly limit: number; readonly offset: number }) => {
  const match = ftsQuery(args.name);
  if (match === undefined) return fail(inputError("the name has no letter to search for"));
  if (!deps.data.has("onrc")) await notReady(deps);
  const rows = await registry.searchPeople({ match, ...(args.role !== undefined ? { role: args.role } : {}), ...(args.county !== undefined ? { county: fold(args.county) } : {}), limit: args.limit + 1, offset: args.offset });
  return {
    people: rows.slice(0, args.limit).map((p) => ({
      name: p.name,
      ...(p.role ? { role: p.role } : {}),
      ...(p.locality || p.county ? { lives_in: [p.locality, p.county].filter(Boolean).join(", ") } : {}),
      company:
        p.firm_name !== null
          ? { name: p.firm_name, ...(p.cui !== null ? { cui: p.cui } : {}), registration: p.reg, ...(p.form ? { legal_form: p.form } : {}), deregistered: p.deregistered === 1 }
          : { registration: p.reg_key, note: "not in the snapshot's company list" },
    })),
    more: rows.length > args.limit,
    note: "the register lists administrators, legal representatives, liquidators and family business members, not shareholders; a name can belong to several people",
  };
};

/**
 * ANAF's VAT registry for up to any number of codes on a day, with the time it was read.
 * Needs no open data: only a clock and ANAF.
 */
export const vatLookup = async (deps: Pick<Deps, "anaf" | "now">, args: { readonly cuis: readonly string[]; readonly day: string }) => {
  const cuis = [...new Set(args.cuis.map(cuiOf))];
  const answer = await deps.anaf.vat(cuis, args.day);
  return { day: args.day, fetchedAt: deps.now(), found: answer.found, notFound: answer.notFound };
};

export const vatStatus = async (deps: Deps, args: { readonly cuis: readonly string[]; readonly date?: string }) => {
  const answer = await vatLookup(deps, { cuis: args.cuis, day: args.date ?? today(deps) });
  return { date: answer.day, found: answer.found, not_found: answer.notFound, source: "ANAF's VAT payer registry, read live" };
};

export const findCaen = async (deps: Deps, registry: Registry, args: { readonly query: string; readonly limit: number }) => {
  if (!deps.data.has("onrc")) await notReady(deps);
  const code = /^\d{4}$/.test(args.query.trim()) ? args.query.trim() : undefined;
  const words = fold(args.query);
  const rows = await registry.findCaen(code === undefined ? words : undefined, code, args.limit);
  if (rows.length === 0) return fail(notFound(`no CAEN class matches "${args.query}"`));
  return { classes: rows.map((r) => ({ code: r.code, revision: r.version === 3 ? "Rev. 3 (2025)" : r.version === 2 ? "Rev. 2 (2008)" : `version ${r.version}`, name: r.name, ...(r.section ? { section: r.section } : {}) })) };
};

export const health = async (deps: Deps, registry: Registry) => {
  const status = await deps.data.status();
  const at = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());
  const years = await registry.statementYears();
  return {
    register: {
      loaded: status.onrc.loaded,
      ...(status.onrc.meta !== undefined
        ? { snapshot: status.onrc.meta["as_of"], dataset: `https://data.gov.ro/dataset/${status.onrc.meta["dataset"]}`, companies: Number(status.onrc.meta["companies"]), people: Number(status.onrc.meta["people"]), licence: status.onrc.meta["licence"], built_at: status.onrc.meta["built_at"] }
        : {}),
      ...(status.onrc.checkedAt !== undefined ? { catalogue_checked_at: at(status.onrc.checkedAt) } : {}),
      ...(status.onrc.building !== undefined ? { building: { ...status.onrc.building, since: at(status.onrc.building.since) } } : {}),
      ...(status.onrc.error !== undefined ? { last_error: status.onrc.error } : {}),
    },
    financial_statements: {
      loaded: status.mf.loaded,
      ...(status.mf.meta !== undefined
        ? {
            years: years.length > 0 ? `${years[0]!.year} to ${years.at(-1)!.year}` : "none",
            statements: Number(status.mf.meta["statements"]),
            licences: status.mf.meta["licences"],
            built_at: status.mf.meta["built_at"],
            newest_year_published: years.filter((y) => y.year === years.at(-1)!.year).map((y) => y.published.slice(0, 10)).sort().at(-1),
          }
        : {}),
      ...(status.mf.checkedAt !== undefined ? { catalogue_checked_at: at(status.mf.checkedAt) } : {}),
      ...(status.mf.building !== undefined ? { building: { ...status.mf.building, since: at(status.mf.building.since) } } : {}),
      ...(status.mf.error !== undefined ? { last_error: status.mf.error } : {}),
    },
    live: "ANAF's VAT registry and balance-sheet services are read on each call",
  };
};
