import { DatabaseSync } from "node:sqlite";

import { drift, fail } from "../../domain/errors.js";
import { registrationKey } from "../../domain/identifiers.js";
import { fold, isoFromRomanian } from "../../domain/text.js";
import { linesOf } from "../files.js";
import { type Progress, inBatches } from "./batches.js";

/**
 * The trade register snapshot as one SQLite file, built from ONRC's CSVs.
 *
 * The files are UTF-8 with a byte order mark, one record per line, fields
 * separated by "^" and never quoted (a company name may hold a double quote).
 * Every table is keyed by the register number's key (identifiers.ts), since
 * the files write the number in both its forms.
 *
 * Birth dates and places of birth, which OD_REPREZENTANTI_LEGALI and
 * OD_REPREZENTANTI_IF publish for people, are not loaded: a person is found by
 * name, and shown with the locality they live in, which is enough to tell two
 * namesakes apart and is what the register itself shows on a company's
 * extract.
 */

export type OnrcFiles = Readonly<Record<"FIRME" | "REPREZENTANTI_LEGALI" | "STARE_FIRMA" | "CAEN_AUTORIZAT" | "N_STARE_FIRMA" | "N_CAEN", string>> &
  Readonly<Partial<Record<"REPREZENTANTI_IF" | "SUCURSALE_ALTE_STATE_MEMBRE", string>>>;

export type OnrcMeta = { readonly dataset: string; readonly asOf: string; readonly fingerprint: string; readonly licence: string; readonly licenceUrl?: string };

/** "Romania" whatever its spelling; blank stays blank. */
const clean = (text: string | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();

/** Rows of a "^" file as objects of its header; a row with the wrong number of fields is counted, not loaded. */
async function* records(path: string, required: readonly string[], skipped: { count: number }): AsyncGenerator<Readonly<Record<string, string>>> {
  let header: readonly string[] | undefined;
  for await (const line of linesOf(path)) {
    if (header === undefined) {
      header = line.split("^").map((h) => h.trim().toUpperCase());
      const missing = required.filter((r) => !header!.includes(r));
      if (missing.length > 0) fail(drift(`${path.split("/").pop()} has no column ${missing.join(", ")}; its header is ${header.join("^")}`));
      continue;
    }
    if (line.trim() === "") continue;
    const fields = line.split("^");
    if (fields.length !== header.length) {
      skipped.count++;
      continue;
    }
    const row: Record<string, string> = {};
    for (let i = 0; i < header.length; i++) row[header[i]!] = fields[i]!;
    yield row;
  }
}

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE status_names (code INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE caen_names (code TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, section TEXT, PRIMARY KEY (code, version)) WITHOUT ROWID;
CREATE TABLE firms (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  cui INTEGER,
  reg TEXT NOT NULL,
  reg_key TEXT,
  reg_date TEXT,
  euid TEXT,
  form TEXT,
  country TEXT, county TEXT, locality TEXT, street TEXT, street_no TEXT, block TEXT, staircase TEXT, floor TEXT, apartment TEXT,
  postal_code TEXT, sector TEXT, address_extra TEXT,
  web TEXT,
  parent_country TEXT,
  county_f TEXT, locality_f TEXT,
  statuses TEXT,
  deregistered INTEGER NOT NULL DEFAULT 0,
  activities TEXT
);
CREATE VIRTUAL TABLE firm_names USING fts5(name, content='', columnsize=0, tokenize="unicode61 remove_diacritics 2");
CREATE TABLE people (
  id INTEGER PRIMARY KEY,
  reg_key TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT,
  locality TEXT, county TEXT, country TEXT,
  family INTEGER NOT NULL DEFAULT 0
);
CREATE VIRTUAL TABLE people_names USING fts5(name, content='', columnsize=0, tokenize="unicode61 remove_diacritics 2");
CREATE TABLE branches (reg_key TEXT NOT NULL, kind TEXT, name TEXT, euid TEXT, cui TEXT, country TEXT);
CREATE TABLE caen_firm (caen TEXT NOT NULL, firm INTEGER NOT NULL, PRIMARY KEY (caen, firm)) WITHOUT ROWID;
`;

export const buildOnrc = async (files: OnrcFiles, out: string, meta: OnrcMeta, progress: Progress = () => {}): Promise<void> => {
  // Not defensive: defensive mode (node:sqlite's default in current Node) ignores journal_mode = OFF, and a rebuild journalled
  // gigabytes. Older Node has no such option and is not defensive; its types do not name it, hence the variable.
  const options = { open: true, defensive: false };
  const db = new DatabaseSync(out, options);
  try {
    db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA cache_size = -200000;");
    db.exec(SCHEMA);
    const skipped = { count: 0 };

    // Nomenclatures: small.
    const statusName = db.prepare("INSERT OR REPLACE INTO status_names (code, name) VALUES (?, ?)");
    for await (const r of records(files.N_STARE_FIRMA, ["COD", "DENUMIRE"], skipped)) if (/^\d+$/.test(r["COD"]!.trim())) statusName.run(Number(r["COD"]), clean(r["DENUMIRE"]));
    const caenName = db.prepare("INSERT OR REPLACE INTO caen_names (code, version, name, section) VALUES (?, ?, ?, ?)");
    db.exec("BEGIN");
    for await (const r of records(files.N_CAEN, ["CLASA", "DENUMIRE", "VERSIUNE_CAEN"], skipped)) {
      // A group's or division's own line leaves CLASA blank (Rev. 3) or repeats the group (Rev. 2): its code is the narrowest given.
      const code = clean(r["CLASA"]) || clean(r["GRUPA"]) || clean(r["DIVIZIUNEA"]);
      if (code !== "") caenName.run(code, Number(r["VERSIUNE_CAEN"]), clean(r["DENUMIRE"]), clean(r["SECTIUNEA"]) || null);
    }
    db.exec("COMMIT");

    // Companies.
    const firm = db.prepare(
      `INSERT INTO firms (name, cui, reg, reg_key, reg_date, euid, form, country, county, locality, street, street_no, block, staircase, floor, apartment, postal_code, sector, address_extra, web, parent_country, county_f, locality_f)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const firmName = db.prepare("INSERT INTO firm_names (rowid, name) VALUES (?, ?)");
    const firmCount = await inBatches(db, records(files.FIRME, ["DENUMIRE", "CUI", "COD_INMATRICULARE"], skipped), (r) => {
      const name = clean(r["DENUMIRE"]);
      const reg = clean(r["COD_INMATRICULARE"]);
      const cui = clean(r["CUI"]);
      const county = clean(r["ADR_JUDET"]);
      const locality = clean(r["ADR_LOCALITATE"]);
      const result = firm.run(
        name,
        /^[1-9]\d{0,9}$/.test(cui) ? Number(cui) : null,
        reg,
        registrationKey(reg) ?? reg.toUpperCase(),
        isoFromRomanian(r["DATA_INMATRICULARE"] ?? "") ?? null,
        clean(r["EUID"]) || null,
        clean(r["FORMA_JURIDICA"]) || null,
        clean(r["ADR_TARA"]) || null,
        county || null,
        locality || null,
        clean(r["ADR_DEN_STRADA"]) || null,
        clean(r["ADR_NR_STRADA"]) || null,
        clean(r["ADR_BLOC"]) || null,
        clean(r["ADR_SCARA"]) || null,
        clean(r["ADR_ETAJ"]) || null,
        clean(r["ADR_APARTAMENT"]) || null,
        clean(r["ADR_COD_POSTAL"]) || null,
        clean(r["ADR_SECTOR"]) || null,
        clean(r["ADR_COMPLETARE"]) || null,
        clean(r["WEB"]) || null,
        clean(r["TARA_FIRMA_MAMA"]) || null,
        fold(county) || null,
        fold(locality) || null,
      );
      firmName.run(result.lastInsertRowid, name);
    }, (n) => progress("companies", n));
    if (firmCount === 0) fail(drift("OD_FIRME holds no company"));
    db.exec("CREATE INDEX firms_reg_key ON firms (reg_key)");

    // Statuses, joined to companies by register key.
    db.exec("CREATE TEMP TABLE st (reg_key TEXT NOT NULL, code INTEGER NOT NULL)");
    const st = db.prepare("INSERT INTO st (reg_key, code) VALUES (?, ?)");
    await inBatches(db, records(files.STARE_FIRMA, ["COD_INMATRICULARE", "COD"], skipped), (r) => {
      const reg = clean(r["COD_INMATRICULARE"]);
      if (/^\d+$/.test(r["COD"]!.trim())) st.run(registrationKey(reg) ?? reg.toUpperCase(), Number(r["COD"]));
    }, (n) => progress("statuses", n));
    progress("joining statuses", 0);
    // One aggregate pass and a keyed join: a correlated subquery per company is minutes slower.
    db.exec(`CREATE TEMP TABLE sg AS SELECT reg_key, group_concat(code, ',') AS s FROM (SELECT DISTINCT reg_key, code FROM st ORDER BY reg_key, code) GROUP BY reg_key;
      CREATE UNIQUE INDEX temp.sg_key ON sg (reg_key);
      UPDATE firms SET statuses = sg.s FROM sg WHERE sg.reg_key = firms.reg_key;
      UPDATE firms SET deregistered = 1 WHERE instr(',' || statuses || ',', ',1084,') > 0;
      DROP TABLE st; DROP TABLE sg;`);

    // Authorised activities: a search table by code, and each company's list.
    db.exec("CREATE TEMP TABLE ca (reg_key TEXT NOT NULL, caen TEXT NOT NULL, version INTEGER)");
    const ca = db.prepare("INSERT INTO ca (reg_key, caen, version) VALUES (?, ?, ?)");
    await inBatches(db, records(files.CAEN_AUTORIZAT, ["COD_INMATRICULARE", "COD_CAEN_AUTORIZAT"], skipped), (r) => {
      const reg = clean(r["COD_INMATRICULARE"]);
      const caen = clean(r["COD_CAEN_AUTORIZAT"]);
      if (/^\d{4}$/.test(caen)) ca.run(registrationKey(reg) ?? reg.toUpperCase(), caen, /^\d$/.test(clean(r["VER_CAEN_AUTORIZAT"])) ? Number(r["VER_CAEN_AUTORIZAT"]) : null);
    }, (n) => progress("activities", n));
    progress("joining activities", 0);
    db.exec(`CREATE INDEX temp.ca_key ON ca (reg_key);
      INSERT OR IGNORE INTO caen_firm (caen, firm) SELECT ca.caen, firms.id FROM ca JOIN firms ON firms.reg_key = ca.reg_key;
      CREATE TEMP TABLE cg AS SELECT reg_key, group_concat(caen || ':' || coalesce(version, ''), ',') AS a FROM (SELECT DISTINCT reg_key, caen, version FROM ca ORDER BY reg_key, caen) GROUP BY reg_key;
      CREATE UNIQUE INDEX temp.cg_key ON cg (reg_key);
      UPDATE firms SET activities = cg.a FROM cg WHERE cg.reg_key = firms.reg_key;
      DROP TABLE ca; DROP TABLE cg;`);

    // People: a company's legal representatives, and the members of a family business.
    const person = db.prepare("INSERT INTO people (reg_key, name, role, locality, county, country, family) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const personName = db.prepare("INSERT INTO people_names (rowid, name) VALUES (?, ?)");
    const addPerson = (reg: string, name: string, role: string, locality: string, county: string, country: string, family: number): void => {
      if (name === "") return;
      const result = person.run(registrationKey(reg) ?? reg.toUpperCase(), name, role || null, locality || null, county || null, country || null, family);
      personName.run(result.lastInsertRowid, name);
    };
    await inBatches(db, records(files.REPREZENTANTI_LEGALI, ["COD_INMATRICULARE", "PERSOANA_IMPUTERNICITA", "CALITATE"], skipped), (r) => {
      addPerson(clean(r["COD_INMATRICULARE"]), clean(r["PERSOANA_IMPUTERNICITA"]), clean(r["CALITATE"]), clean(r["LOCALITATE"]), clean(r["JUDET"]), clean(r["TARA"]), 0);
    }, (n) => progress("representatives", n));
    if (files.REPREZENTANTI_IF !== undefined) {
      await inBatches(db, records(files.REPREZENTANTI_IF, ["COD_INMATRICULARE", "NUME", "CALITATE"], skipped), (r) => {
        addPerson(clean(r["COD_INMATRICULARE"]), clean(r["NUME"]), clean(r["CALITATE"]), "", "", "", 1);
      }, (n) => progress("family business members", n));
    }
    db.exec("CREATE INDEX people_reg_key ON people (reg_key)");

    if (files.SUCURSALE_ALTE_STATE_MEMBRE !== undefined) {
      const branch = db.prepare("INSERT INTO branches (reg_key, kind, name, euid, cui, country) VALUES (?, ?, ?, ?, ?, ?)");
      await inBatches(db, records(files.SUCURSALE_ALTE_STATE_MEMBRE, ["COD_INMATRICULARE"], skipped), (r) => {
        const reg = clean(r["COD_INMATRICULARE"]);
        branch.run(registrationKey(reg) ?? reg.toUpperCase(), clean(r["TIP_UNITATE"]) || null, clean(r["DENUMIRE_SUCURSALA"]) || null, clean(r["EUID"]) || null, clean(r["COD_FISCAL"]).replace(/^0$/, "") || null, clean(r["TARA"]) || null);
      }, () => {});
      db.exec("CREATE INDEX branches_reg_key ON branches (reg_key)");
    }

    progress("indexing", 0);
    db.exec(`CREATE INDEX firms_cui ON firms (cui) WHERE cui IS NOT NULL;
      CREATE INDEX firms_place ON firms (county_f, locality_f);
      INSERT INTO firm_names (firm_names) VALUES ('optimize');
      INSERT INTO people_names (people_names) VALUES ('optimize');
      ANALYZE;`);
    const peopleCount = (db.prepare("SELECT count(*) AS n FROM people").get() as { n: number }).n;
    const setMeta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
    const entries: Record<string, string> = {
      source: "onrc",
      dataset: meta.dataset,
      as_of: meta.asOf,
      fingerprint: meta.fingerprint,
      licence: meta.licence,
      licence_url: meta.licenceUrl ?? "",
      built_at: new Date().toISOString(),
      companies: String(firmCount),
      people: String(peopleCount),
      skipped_rows: String(skipped.count),
    };
    for (const [k, v] of Object.entries(entries)) setMeta.run(k, v);
    db.exec("PRAGMA journal_mode = DELETE");
  } finally {
    db.close();
  }
};
