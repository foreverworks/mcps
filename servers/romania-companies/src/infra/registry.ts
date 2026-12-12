import type { DataPort } from "../app/ports.js";
import type { SqlValue } from "./sql/port.js";

/**
 * The queries, over whichever database the data port holds: the two files
 * attached side by side or one D1 database. A table is named through the port
 * (`o.firms` or `firms`), so each statement is written once. Every lookup is by
 * an index: a fiscal code, a register key, a full-text match, a county and
 * locality, a CAEN code.
 */

export type FirmRow = {
  readonly id: number;
  readonly name: string;
  readonly cui: number | null;
  readonly reg: string;
  readonly reg_key: string;
  readonly reg_date: string | null;
  readonly euid: string | null;
  readonly form: string | null;
  readonly country: string | null;
  readonly county: string | null;
  readonly locality: string | null;
  readonly street: string | null;
  readonly street_no: string | null;
  readonly block: string | null;
  readonly staircase: string | null;
  readonly floor: string | null;
  readonly apartment: string | null;
  readonly postal_code: string | null;
  readonly sector: string | null;
  readonly address_extra: string | null;
  readonly web: string | null;
  readonly parent_country: string | null;
  readonly statuses: string | null;
  readonly deregistered: number;
  readonly activities: string | null;
};

export type PersonRow = { readonly name: string; readonly role: string | null; readonly locality: string | null; readonly county: string | null; readonly country: string | null; readonly family: number };
export type BranchRow = { readonly kind: string | null; readonly name: string | null; readonly euid: string | null; readonly cui: string | null; readonly country: string | null };
export type StatementRow = { readonly year: number; readonly kind: string; readonly caen: string | null; readonly vals: string; readonly codes: string; readonly labels: string; readonly source: string; readonly published: string };
export type FoundPerson = PersonRow & { readonly reg_key: string; readonly firm_name: string | null; readonly cui: number | null; readonly reg: string | null; readonly deregistered: number | null; readonly form: string | null; readonly firm_county: string | null };
export type FoundFirm = Pick<FirmRow, "name" | "cui" | "reg" | "reg_date" | "form" | "county" | "locality" | "statuses" | "deregistered"> & { readonly main_caen: string | null; readonly main_year: number | null };

export type FirmQuery = {
  readonly match?: string;
  readonly caen?: string;
  readonly activity: "main" | "authorised";
  readonly county?: string;
  readonly locality?: string;
  readonly form?: string;
  readonly includeDeregistered: boolean;
  readonly limit: number;
  readonly offset: number;
};

export type PersonQuery = { readonly match: string; readonly role?: string; readonly county?: string; readonly limit: number; readonly offset: number };

/** The words that start a locality in the register, folded, and the bare name. */
const LOCALITY_PREFIXES = ["", "municipiul ", "oras ", "loc. ", "sat ", "comuna "] as const;

export type Registry = ReturnType<typeof makeRegistry>;

type CaenName = { readonly name: string; readonly version: number };

/** The name in the revision asked, else Rev. 2's, else the newest. */
const caenPick = (rows: readonly CaenName[], version: number | undefined): CaenName | undefined =>
  (version !== undefined ? rows.find((r) => r.version === version) : undefined) ?? rows.find((r) => r.version === 2) ?? rows[0];

export const makeRegistry = (data: DataPort) => {
  const sql = data.sql;
  const all = <T>(statement: string, ...params: SqlValue[]): Promise<T[]> => sql.all<T>(statement, params);
  /** Every name of each code, newest revision first: codes deduplicated, at most 90 bound at once (D1 takes 100). */
  const caenRows = async (codes: readonly string[]): Promise<Map<string, CaenName[]>> => {
    const out = new Map<string, CaenName[]>();
    if (!data.has("onrc")) return out;
    const unique = [...new Set(codes)];
    for (let i = 0; i < unique.length; i += 90) {
      const chunk = unique.slice(i, i + 90);
      const rows = await all<CaenName & { code: string }>(`SELECT code, name, version FROM ${o("caen_names")} WHERE code IN (${chunk.map(() => "?").join(", ")}) ORDER BY version DESC`, ...chunk);
      for (const { code, name, version } of rows) out.set(code, [...(out.get(code) ?? []), { name, version }]);
    }
    return out;
  };
  /** A table of the register, and of the statements, as this database names it. */
  const o = (name: string): string => sql.table("onrc", name);
  const mf = (name: string): string => sql.table("mf", name);
  const mainCaen = (): string => (data.has("mf") ? `(SELECT caen FROM ${mf("latest")} l WHERE l.cui = f.cui)` : "NULL");
  const mainYear = (): string => (data.has("mf") ? `(SELECT year FROM ${mf("latest")} l WHERE l.cui = f.cui)` : "NULL");

  return {
    firmsByCui: async (cui: number): Promise<FirmRow[]> => (data.has("onrc") ? all<FirmRow>(`SELECT * FROM ${o("firms")} WHERE cui = ? ORDER BY deregistered, reg_date DESC`, cui) : []),
    firmsByKey: async (key: string): Promise<FirmRow[]> => (data.has("onrc") ? all<FirmRow>(`SELECT * FROM ${o("firms")} WHERE reg_key = ? ORDER BY deregistered`, key) : []),
    peopleOf: async (regKey: string): Promise<PersonRow[]> =>
      data.has("onrc") ? all<PersonRow>(`SELECT name, role, locality, county, country, family FROM ${o("people")} WHERE reg_key = ? ORDER BY family, id`, regKey) : [],
    branchesOf: async (regKey: string): Promise<BranchRow[]> => (data.has("onrc") ? all<BranchRow>(`SELECT kind, name, euid, cui, country FROM ${o("branches")} WHERE reg_key = ?`, regKey) : []),
    statusNames: async (): Promise<ReadonlyMap<number, string>> =>
      data.has("onrc") ? new Map((await all<{ code: number; name: string }>(`SELECT code, name FROM ${o("status_names")}`)).map((r) => [r.code, r.name])) : new Map(),
    /** The names of several codes, each in the revision asked if it has one there, in one query per 90 codes rather than one per code. */
    caenNames: async (wanted: readonly { readonly code: string; readonly version?: number | undefined }[]): Promise<(CaenName | undefined)[]> => {
      const rows = await caenRows(wanted.map((w) => w.code));
      return wanted.map((w) => caenPick(rows.get(w.code) ?? [], w.version));
    },
    /**
     * Four-digit classes (what search_companies takes) whose name has every word, or that belong to a group or
     * division whose name has them: "brutarie" is only in group 107's name, so it finds 1071, 1072 and 1073.
     */
    findCaen: async (match: string | undefined, code: string | undefined, limit: number): Promise<{ code: string; version: number; name: string; section: string | null }[]> => {
      if (!data.has("onrc")) return [];
      if (code !== undefined) return all(`SELECT code, version, name, section FROM ${o("caen_names")} WHERE code = ? ORDER BY version DESC`, code);
      const rows = await all<{ code: string; version: number; name: string; section: string | null }>(`SELECT code, version, name, section FROM ${o("caen_names")} WHERE version >= 2 ORDER BY version DESC, code`);
      const words = (match ?? "").split(" ").filter((w) => w !== "");
      const hit = (name: string): boolean => {
        const folded = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
        return words.every((w) => folded.includes(w));
      };
      const groups = rows.filter((r) => r.code.length < 4 && hit(r.name));
      return rows
        .filter((r) => r.code.length === 4 && (hit(r.name) || groups.some((g) => g.version === r.version && r.code.startsWith(g.code))))
        .slice(0, limit);
    },
    latestCaen: async (cui: number): Promise<{ caen: string | null; year: number } | undefined> =>
      data.has("mf") ? sql.get<{ caen: string | null; year: number }>(`SELECT caen, year FROM ${mf("latest")} WHERE cui = ?`, [cui]) : undefined,
    statements: async (cui: number): Promise<StatementRow[]> =>
      data.has("mf")
        ? all<StatementRow>(
            `SELECT s.year, s.kind, s.caen, s.vals, h.codes, h.labels, h.source, h.published FROM ${mf("statements")} s JOIN ${mf("sheets")} h ON h.year = s.year AND h.kind = s.kind WHERE s.cui = ? ORDER BY s.year`,
            cui,
          )
        : [],
    statementYears: async (): Promise<{ year: number; kind: string; rows: number; published: string; source: string }[]> =>
      data.has("mf") ? all(`SELECT year, kind, rows, published, source FROM ${mf("sheets")} ORDER BY year, kind`) : [],
    searchFirms: async (q: FirmQuery): Promise<FoundFirm[]> => {
      if (!data.has("onrc")) return [];
      const joins: string[] = [];
      const where: string[] = [];
      const params: SqlValue[] = [];
      if (q.match !== undefined) {
        joins.push(`JOIN ${o("firm_names")} n ON n.rowid = f.id`);
        where.push("n.firm_names MATCH ?");
        params.push(q.match);
      }
      if (q.caen !== undefined) {
        if (q.activity === "authorised") {
          joins.push(`JOIN ${o("caen_firm")} c ON c.firm = f.id`);
          where.push("c.caen = ?");
        } else {
          if (!data.has("mf")) return [];
          joins.push(`JOIN ${mf("latest")} l ON l.cui = f.cui`);
          where.push("l.caen = ?");
        }
        params.push(q.caen);
      }
      if (q.county !== undefined) {
        where.push("f.county_f = ?");
        params.push(q.county);
      }
      if (q.locality !== undefined) {
        // A locality and the ones its name starts: "bucuresti" is every sector. ONRC writes a town as
        // "Municipiul Cluj-Napoca", "Oras Navodari", "Loc. Sovata, Oras Sovata" or "Sat Floresti, Comuna Floresti",
        // so the name typed matches after each of those words as well as bare.
        where.push(`(${LOCALITY_PREFIXES.map(() => "(f.locality_f >= ? AND f.locality_f < ?)").join(" OR ")})`);
        for (const prefix of LOCALITY_PREFIXES) params.push(`${prefix}${q.locality}`, `${prefix}${q.locality}\uffff`);
      }
      if (q.form !== undefined) {
        where.push("f.form = ?");
        params.push(q.form);
      }
      if (!q.includeDeregistered) where.push("f.deregistered = 0");
      const statement = `SELECT f.name, f.cui, f.reg, f.reg_date, f.form, f.county, f.locality, f.statuses, f.deregistered, ${mainCaen()} AS main_caen, ${mainYear()} AS main_year
        FROM ${o("firms")} f ${joins.join(" ")} ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY f.deregistered, length(f.name), f.name LIMIT ? OFFSET ?`;
      return all<FoundFirm>(statement, ...params, q.limit, q.offset);
    },
    searchPeople: async (q: PersonQuery): Promise<FoundPerson[]> => {
      if (!data.has("onrc")) return [];
      const where = ["pn.people_names MATCH ?"];
      const params: SqlValue[] = [q.match];
      if (q.role !== undefined) {
        // instr, not LIKE: D1 refuses a LIKE pattern over 50 bytes, and a role's % or _ is not a wildcard. Case folds for ASCII only, as LIKE did.
        where.push("instr(lower(p.role), ?) > 0");
        params.push(q.role.toLowerCase());
      }
      if (q.county !== undefined) {
        where.push("f.county_f = ?");
        params.push(q.county);
      }
      const statement = `SELECT p.name, p.role, p.locality, p.county, p.country, p.family, p.reg_key, f.name AS firm_name, f.cui, f.reg, f.deregistered, f.form, f.county AS firm_county
        FROM ${o("people_names")} pn JOIN ${o("people")} p ON p.id = pn.rowid LEFT JOIN ${o("firms")} f ON f.reg_key = p.reg_key
        WHERE ${where.join(" AND ")} ORDER BY coalesce(f.deregistered, 1), length(p.name), p.name, f.name LIMIT ? OFFSET ?`;
      return all<FoundPerson>(statement, ...params, q.limit, q.offset);
    },
  };
};
