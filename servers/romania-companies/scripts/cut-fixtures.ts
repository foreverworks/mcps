/**
 * Cuts the test fixtures (test/fixtures) from the real open data, keeping every
 * file's exact format and replacing everything that identifies someone.
 *
 *   npx tsx scripts/cut-fixtures.ts --onrc <dir> --mf <dir> --probe <dir>
 *
 * - `--onrc`: the ONRC register files as downloaded (od_firme.csv,
 *   od_reprezentanti_legali.csv, od_stare_firma.csv, od_caen_autorizat.csv,
 *   od_reprezentanti_if.csv, od_sucursale_alte_state_membre.csv, n_stare_firma.csv,
 *   n_caen.csv).
 * - `--mf`: the Ministry of Finance data files, named `<year>-<kind>-<i>` as the
 *   server's own download names them (a column list is not kept there).
 * - `--probe`: `ckan-onrc.json` and `ckan-mf.json`, data.gov.ro's package_search
 *   answers, and `cols/`, the Ministry's column lists (`label;iNN`, Windows-1250)
 *   by the name they are published under.
 *
 * What is kept from the real files: the byte-level format (byte order mark, `^`
 * and `,` separators, CRLF, the real headers), both forms of the register
 * number, the legal forms, statuses, authorised CAEN codes, roles and the
 * places, a real subset of the nomenclatures, the Ministry's real column lists
 * and the shape of data.gov.ro's catalogue.
 *
 * What is replaced: every company name, person name, street address, postal
 * code, web address, register number, fiscal code (invented, with a valid
 * control digit), birth date and birthplace; amounts are scaled by a factor per
 * company. Everything is chosen by hash, so the same inputs cut the same files.
 *
 * Deliberate departures from the real catalogue, to exercise the loader: the
 * 2012 abridged statements have no column list of their own (they borrow the
 * nearest year's), a second data file of the same year and kind is a stale copy
 * with every amount multiplied by seven (the newest file must win), one company
 * has a twin entry with the same fiscal code under an older register number, and
 * one company has statements but no register entry.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { romanianCif } from "@foreverworks/mcp-kit";

import { registrationKey } from "../src/domain/identifiers.js";
import { fold } from "../src/domain/text.js";
import { kindOf, yearOfFile } from "../src/infra/catalogue.js";

// ------------------------------------------------------------------ plumbing

const BOM = "﻿";
const CRLF = "\r\n";

const { values: args } = parseArgs({ options: { onrc: { type: "string" }, mf: { type: "string" }, probe: { type: "string" }, out: { type: "string" } } });
const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};
const onrcDir = args.onrc ?? fail("--onrc <dir> is required");
const mfDir = args.mf ?? fail("--mf <dir> is required");
const probeDir = args.probe ?? fail("--probe <dir> is required");
const outDir = args.out ?? join(dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures");

const hashOf = (text: string): Buffer => createHash("sha1").update(text).digest();
const hashKey = (text: string): string => hashOf(text).toString("hex");
const hashNum = (text: string, modulo: number): number => hashOf(text).readUInt32BE(0) % modulo;
const pick = <T>(pool: readonly T[], seed: string): T => pool[hashNum(seed, pool.length)]!;

/** A file's lines, without its byte order mark and line ending. */
async function* linesOf(path: string): AsyncGenerator<string> {
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  let first = true;
  for await (const raw of lines) {
    const line = first && raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    first = false;
    yield line.endsWith("\r") ? line.slice(0, -1) : line;
  }
}

type Row = readonly string[];
/** The header and then the rows of a "^" file. */
const readCaret = async function* (path: string): AsyncGenerator<{ header: Row; row: Row | undefined }> {
  let header: Row | undefined;
  for await (const line of linesOf(path)) {
    if (header === undefined) {
      header = line.split("^");
      yield { header, row: undefined };
      continue;
    }
    if (line.trim() === "") continue;
    const row = line.split("^");
    if (row.length === header.length) yield { header, row };
  }
};

const colOf = (header: Row, name: string): number => {
  const at = header.indexOf(name);
  return at === -1 ? fail(`no column ${name}`) : at;
};

const caretFile = (header: Row, rows: readonly Row[]): string => BOM + [header.join("^"), ...rows.map((r) => r.join("^"))].map((l) => l + CRLF).join("");

// ------------------------------------------------------------------ invented values

const SURNAMES = ["TESTARU", "EXEMPLEANU", "FICTIVESCU", "DEMONESCU", "PROBEANU", "MODELESCU", "SAMPLEANU", "INVENTESCU", "ȘABLONESCU", "ȚESTARU", "NEREALESCU", "IPOTETEANU"];
const GIVEN = ["ANA", "MARIA", "ION", "ANDREI", "IOANA", "MIHAI", "ELENA", "RADU", "MIRELA", "VASILE", "CARMEN", "DAN", "GABRIELA", "OVIDIU", "LAURA", "TUDOR"];
const BIRTHPLACES = ["ORAȘ EXEMPLU", "SAT DEMO", "LOCALITATEA TEST", "COMUNA MODEL"];
const COUNTIES_FOR_BIRTH = ["ALBA", "ARGES", "CLUJ", "MURES", "TIMIS", "IASI"];
const STREETS = ["Str. Exemplului", "Aleea Teiului", "B-dul Fictiv", "Str. Probei", "Str. Mărțișorului", "Str. Cercetării", "Șos. Demonstrației", "Str. Mierlei", "Piața Modelului", "Str. Ținutului"];
/** A name in the representatives file that is a company, not a person (liquidators and administrators are often firms). */
const isEntity = (name: string): boolean => /\b(IPURL|SRL|SA|SPRL|CII|IP|SCP|SC)\b|\bS\.C\.|\bC\.I\.I\./.test(name);

/** Where invented people live: places that exist, none of them anyone's. */
const HOMES: readonly (readonly [string, string])[] = [
  ["Bucureşti Sectorul 3", "Bucureşti"],
  ["Municipiul Cluj-Napoca", "Cluj"],
  ["Iaşi", "Iaşi"],
  ["Timişoara", "Timiş"],
  ["Municipiul Constanţa", "Constanţa"],
  ["Municipiul Braşov", "Braşov"],
];
const INSOLVENCY = ["ALFA INSOLV", "DELTA LICHIDĂRI", "ORIZONT INSOLV", "PRIMA RECUPERARE"];

/** A person's name as the register writes it: surname first. */
const personName = (seed: string): { surname: string; given: string; full: string } => {
  const surname = pick(SURNAMES, `${seed}/s`);
  const given = pick(GIVEN, `${seed}/g`);
  return { surname, given, full: `${surname} ${given}` };
};

/** Every digit of a text replaced by one from its hash, the rest kept: a postal code stays six characters wide. */
const scramble = (text: string, seed: string): string => {
  const bytes = hashOf(`${seed}|${text}`);
  let i = 0;
  return text.replace(/\d/g, () => String(bytes[i++ % bytes.length]! % 10));
};

/** An invented fiscal code with a valid control digit, from a counter. */
const cuiOf = (n: number): number => {
  const body = String(3_000_000 + n * 37_171);
  for (let c = 0; c < 10; c++) {
    const candidate = `${body}${c}`;
    if (romanianCif(candidate).ok) return Number(candidate);
  }
  return fail(`no control digit for ${body}`);
};

/** The register number's parts, from either form. */
type Reg = { readonly letter: string; readonly county: number; readonly serial: number; readonly year: number; readonly style: "old" | "new" };
const OLD = /^([JFC])\s*(\d{1,2})\s*\/\s*(\d{1,7})\s*\/\s*(\d{4})$/;
const NEW = /^([JFC])(\d{4})(\d{6})(\d{2})(\d)$/;
const regOf = (text: string): Reg | undefined => {
  const t = text.trim().toUpperCase();
  const old = OLD.exec(t);
  if (old !== null) return { letter: old[1]!, county: Number(old[2]), serial: Number(old[3]), year: Number(old[4]), style: "old" };
  const neu = NEW.exec(t);
  if (neu !== null) return { letter: neu[1]!, county: Number(neu[4]), serial: Number(neu[3]), year: Number(neu[2]), style: "new" };
  return undefined;
};
/** A register number written in a form. The new form's control digit is the digit sum, which this server never checks. */
const regText = (r: Reg, style: "old" | "new" = r.style): string => {
  if (style === "old") return `${r.letter}${r.county}/${r.serial}/${r.year}`;
  const body = `${r.year}${String(r.serial).padStart(6, "0")}${String(r.county).padStart(2, "0")}`;
  const control = [...body].reduce((sum, d) => sum + Number(d), 0) % 10;
  return `${r.letter}${body}${control}`;
};
/** The same company's number with an invented serial, in the form given. */
const inventedReg = (real: Reg, seed: string): Reg => ({ ...real, serial: 1 + hashNum(`${seed}/serial`, 4_000) + (real.style === "new" ? 20_000 : 0) });

// ------------------------------------------------------------------ the plan

type Slot = {
  readonly id: string;
  /** Invented names, one per company this slot picks. */
  readonly names: readonly string[];
  readonly forms: readonly string[];
  readonly county?: string;
  readonly style?: "old" | "new";
  readonly mf?: "uu" | "bl" | "ifn";
  readonly reps?: boolean;
  /** At least one representative has a locality: in the real file only liquidators, judicial administrators and a few administrators do. */
  readonly place?: "administrator" | "any";
  readonly caen?: boolean;
  readonly status?: "1084";
  readonly members?: boolean;
  readonly branch?: boolean;
  readonly web?: boolean;
  readonly parent?: boolean;
  readonly quote?: boolean;
  readonly noCui?: boolean;
  readonly county00?: boolean;
  readonly from?: number;
};

const SLOTS: readonly Slot[] = [
  { id: "bucharest-srl", forms: ["SRL"], county: "bucuresti", style: "old", mf: "uu", reps: true, caen: true, names: ["LUMINA SOFT SRL", "ARGO CONSULT SRL", "ATELIER ȚESUT SRL", "ORION LOGISTIC SRL"] },
  { id: "administrator-place", forms: ["SRL"], reps: true, place: "administrator", caen: true, names: ["ZENIT CONSULT SRL", "MODERN HABITAT SRL"] },
  { id: "bucharest-srl-new", forms: ["SRL"], county: "bucuresti", style: "new", mf: "uu", reps: true, caen: true, names: ["PIXEL MEDIA SRL"] },
  { id: "cluj-srl", forms: ["SRL"], county: "cluj", mf: "uu", reps: true, caen: true, names: ["CARPATICA BUILD SRL", "SILVA TRANS SRL", "BRUTĂRIA ZORILE SRL"] },
  { id: "brasov-srl", forms: ["SRL"], county: "brasov", mf: "uu", reps: true, caen: true, names: ["MEZZO AGRO SRL"] },
  { id: "timis-srl-bl", forms: ["SRL"], county: "timis", mf: "bl", reps: true, caen: true, names: ["TERRA PROD SRL"] },
  { id: "sa-bl", forms: ["SA"], mf: "bl", reps: true, caen: true, web: true, names: ["VERDE INDUSTRIES SA", "MARMURA ȘI GRANIT SA"] },
  { id: "sa-parent", forms: ["SA", "SRL"], mf: "bl", reps: true, caen: true, parent: true, names: ["NORDIC GROUP ROMANIA SA"] },
  { id: "lender-ifn", forms: ["SA", "SRL"], mf: "ifn", reps: true, caen: true, names: ["CREDIT SOLARIS IFN SA"] },
  { id: "srl-quoted", forms: ["SRL"], reps: true, caen: true, quote: true, names: ['INFORMATICA "SOFT-DEMO" SRL'] },
  { id: "srl-new-2025", forms: ["SRL"], style: "new", county00: true, reps: true, caen: true, names: ["START-UP FICTIV SRL"] },
  { id: "srl-rural", forms: ["SRL"], style: "old", reps: true, caen: true, names: ["CAMPIA VERDE SRL", "DUNĂREA TRANSPORT SRL"] },
  { id: "pfa", forms: ["PFA"], caen: true, names: ["PERSOANĂ FIZICĂ AUTORIZATĂ"] },
  { id: "ii", forms: ["II"], caen: true, names: ["ÎNTREPRINDERE INDIVIDUALĂ"] },
  { id: "family", forms: ["IF"], members: true, caen: true, names: ["ÎNTREPRINDERE FAMILIALĂ", "ÎNTREPRINDERE FAMILIALĂ", "ÎNTREPRINDERE FAMILIALĂ"] },
  { id: "struck-off", forms: ["SRL"], status: "1084", reps: true, place: "any", caen: true, names: ["VECHIUL ATELIER SRL", "FOST COMERȚ SRL", "ARHIVA TRANSPORT SRL"] },
  { id: "with-branch", forms: ["SRL", "SA"], branch: true, reps: true, caen: true, names: ["EUROFORDEN DEMO SRL"] },
  { id: "no-cui", forms: ["SRL", "SA"], noCui: true, names: ["PUNCT DE LUCRU SRL"] },
];

type Candidate = {
  readonly slot: Slot;
  readonly row: Row;
  readonly regKey: string;
  readonly cui: number;
  readonly rank: string;
};

// ------------------------------------------------------------------ the Ministry's files

const MF_PLAN: Readonly<Record<number, readonly string[]>> = {
  2012: ["UU"],
  2013: ["UU"],
  2014: ["UU", "BL_BS_SL"],
  2015: ["UU", "IFN"],
  2023: ["UU"],
  2024: ["UU", "BL_BS_SL"],
  2025: ["UU", "BL_BS_SL"],
};
const MF_DATASETS = new Set([
  "situatii_financiare_2012",
  "situatii_financiare_2013",
  "situatii_financiare_2014",
  "situatii_financiare_2015",
  "situatii_financiare2023",
  "situatii_financiare_2024",
  "situatii_financiare_2024_actualizat",
  "situatii_financiare_2025",
  "date_de_identificare_platitori_actualizate_iunie_2023",
]);
/** The one column list left out of the catalogue, so its data file has to borrow another year's. */
const WITHOUT_COLUMN_LIST = new Set(["web_UU_2012.csv"]);

const mfFileOf = async (year: number, kind: string): Promise<string | undefined> => {
  const names = (await readdir(mfDir)).filter((n) => new RegExp(`^${year}-${kind}-\\d+$`).test(n)).sort();
  return names[0] === undefined ? undefined : join(mfDir, names[0]);
};

/** The real rows of a Ministry data file for some fiscal codes; undefined when the file is not there. */
const mfRows = async (path: string, wanted: ReadonlySet<number> | undefined): Promise<{ header: string; rows: Map<number, string[]> }> => {
  const rows = new Map<number, string[]>();
  let header = "";
  for await (const line of linesOf(path)) {
    if (header === "") {
      header = line;
      continue;
    }
    const fields = line.split(",");
    const cui = Number(fields[0]);
    if (wanted === undefined || wanted.has(cui)) rows.set(cui, fields);
  }
  return { header, rows };
};

/** Every fiscal code in a Ministry data file, without holding its rows. */
const cuisIn = async (year: number, kind: string): Promise<Set<number>> => {
  const path = await mfFileOf(year, kind);
  const out = new Set<number>();
  if (path === undefined) return out;
  let first = true;
  for await (const line of linesOf(path)) {
    if (first) first = false;
    else out.add(Number(line.slice(0, line.indexOf(","))));
  }
  return out;
};

// ------------------------------------------------------------------ 1. the candidates

console.error("reading the Ministry's sets");
const uuBoth = await (async () => {
  const [now, old] = [await cuisIn(2025, "UU"), await cuisIn(2014, "UU")];
  return new Set([...now].filter((c) => c > 0 && old.has(c)));
})();
const blBoth = await (async () => {
  const [now, old] = [await cuisIn(2025, "BL_BS_SL"), await cuisIn(2014, "BL_BS_SL")];
  return new Set([...now].filter((c) => old.has(c)));
})();
const ifnSet = await cuisIn(2015, "IFN");
const mfSet = (kind: "uu" | "bl" | "ifn"): ReadonlySet<number> => (kind === "uu" ? uuBoth : kind === "bl" ? blBoth : ifnSet);

console.error("reading the small register files");
const memberCount = new Map<string, number>();
for await (const { header, row } of readCaret(join(onrcDir, "od_reprezentanti_if.csv"))) {
  if (row === undefined) continue;
  const key = registrationKey(row[colOf(header, "COD_INMATRICULARE")]!);
  if (key !== undefined) memberCount.set(key, (memberCount.get(key) ?? 0) + 1);
}
const branchKeys = new Set<string>();
for await (const { header, row } of readCaret(join(onrcDir, "od_sucursale_alte_state_membre.csv"))) {
  if (row === undefined) continue;
  const key = registrationKey(row[colOf(header, "COD_INMATRICULARE")]!);
  if (key !== undefined) branchKeys.add(key);
}
const placedAdministrator = new Set<string>();
const placedAny = new Set<string>();
for await (const { header, row } of readCaret(join(onrcDir, "od_reprezentanti_legali.csv"))) {
  if (row === undefined || row[colOf(header, "LOCALITATE")]!.trim() === "") continue;
  const key = registrationKey(row[colOf(header, "COD_INMATRICULARE")]!);
  if (key === undefined) continue;
  placedAny.add(key);
  if (row[colOf(header, "CALITATE")]!.trim() === "administrator") placedAdministrator.add(key);
}
const struckOff = new Set<string>();
for await (const { header, row } of readCaret(join(onrcDir, "od_stare_firma.csv"))) {
  if (row === undefined) continue;
  if (row[colOf(header, "COD")] === "1084") {
    const key = registrationKey(row[colOf(header, "COD_INMATRICULARE")]!);
    if (key !== undefined) struckOff.add(key);
  }
}

console.error("scanning the companies", new Date().toISOString());
const CANDIDATES_PER_SLOT = 150;
const best = new Map<string, Candidate[]>(SLOTS.map((s) => [s.id, []]));
let firmeHeader: Row = [];
for await (const { header, row } of readCaret(join(onrcDir, "od_firme.csv"))) {
  if (row === undefined) {
    firmeHeader = header;
    continue;
  }
  const at = (name: string): string => row[colOf(header, name)]!.trim();
  const reg = at("COD_INMATRICULARE");
  const parsed = regOf(reg);
  const key = registrationKey(reg);
  if (parsed === undefined || key === undefined) continue;
  const cui = /^[1-9]\d{0,9}$/.test(at("CUI")) ? Number(at("CUI")) : 0;
  const form = at("FORMA_JURIDICA");
  const county = fold(at("ADR_JUDET"));
  const name = at("DENUMIRE");
  for (const slot of SLOTS) {
    if (!slot.forms.includes(form)) continue;
    if (slot.county !== undefined && county !== slot.county) continue;
    if (slot.style !== undefined && parsed.style !== slot.style) continue;
    if (slot.county00 === true && !(parsed.county === 0 && parsed.year >= 2025)) continue;
    if (slot.mf !== undefined && !mfSet(slot.mf).has(cui)) continue;
    if (slot.noCui === true ? cui !== 0 || !/FILIALA|SUCURSALA/i.test(name) : cui === 0) continue;
    if (slot.status === "1084" && !struckOff.has(key)) continue;
    if (slot.status === undefined && struckOff.has(key)) continue;
    if (slot.members === true && (memberCount.get(key) ?? 0) < 2) continue;
    if (slot.branch === true && !branchKeys.has(key)) continue;
    if (slot.place === "administrator" && !placedAdministrator.has(key)) continue;
    if (slot.place === "any" && !placedAny.has(key)) continue;
    if (slot.web === true && at("WEB") === "") continue;
    if (slot.parent === true && at("TARA_FIRMA_MAMA") === "") continue;
    if (slot.quote === true ? !name.includes('"') : name.includes('"')) continue;
    if (name.length > 70) continue;
    const list = best.get(slot.id)!;
    list.push({ slot, row, regKey: key, cui, rank: hashKey(`${slot.id}|${key}`) });
    if (list.length > CANDIDATES_PER_SLOT * 2) {
      list.sort((a, b) => a.rank.localeCompare(b.rank));
      list.length = CANDIDATES_PER_SLOT;
    }
  }
}
for (const list of best.values()) {
  list.sort((a, b) => a.rank.localeCompare(b.rank));
  list.length = Math.min(list.length, CANDIDATES_PER_SLOT);
}

// ------------------------------------------------------------------ 2. what each candidate needs from the big side files

const candidateKeys = new Set([...best.values()].flat().map((c) => c.regKey));
const MAX_REPS = 4;
const MAX_CAEN = 10;

console.error("scanning the representatives, activities and statuses");
const repsOf = new Map<string, { row: Row }[]>();
let repsHeader: Row = [];
for await (const { header, row } of readCaret(join(onrcDir, "od_reprezentanti_legali.csv"))) {
  if (row === undefined) {
    repsHeader = header;
    continue;
  }
  const key = registrationKey(row[colOf(header, "COD_INMATRICULARE")]!);
  if (key === undefined || !candidateKeys.has(key)) continue;
  const list = repsOf.get(key) ?? [];
  list.push({ row });
  repsOf.set(key, list);
}
const caenOf = new Map<string, { row: Row }[]>();
let caenHeader: Row = [];
for await (const { header, row } of readCaret(join(onrcDir, "od_caen_autorizat.csv"))) {
  if (row === undefined) {
    caenHeader = header;
    continue;
  }
  const key = registrationKey(row[colOf(header, "COD_INMATRICULARE")]!);
  if (key === undefined || !candidateKeys.has(key)) continue;
  const list = caenOf.get(key) ?? [];
  list.push({ row });
  caenOf.set(key, list);
}
const statusOf = new Map<string, { row: Row }[]>();
let statusHeader: Row = [];
for await (const { header, row } of readCaret(join(onrcDir, "od_stare_firma.csv"))) {
  if (row === undefined) {
    statusHeader = header;
    continue;
  }
  const key = registrationKey(row[colOf(header, "COD_INMATRICULARE")]!);
  if (key === undefined || !candidateKeys.has(key)) continue;
  const list = statusOf.get(key) ?? [];
  list.push({ row });
  statusOf.set(key, list);
}
const membersOf = new Map<string, { row: Row }[]>();
let membersHeader: Row = [];
for await (const { header, row } of readCaret(join(onrcDir, "od_reprezentanti_if.csv"))) {
  if (row === undefined) {
    membersHeader = header;
    continue;
  }
  const key = registrationKey(row[colOf(header, "COD_INMATRICULARE")]!);
  if (key === undefined || !candidateKeys.has(key)) continue;
  const list = membersOf.get(key) ?? [];
  list.push({ row });
  membersOf.set(key, list);
}
const branchesOf = new Map<string, { row: Row }[]>();
let branchHeader: Row = [];
for await (const { header, row } of readCaret(join(onrcDir, "od_sucursale_alte_state_membre.csv"))) {
  if (row === undefined) {
    branchHeader = header;
    continue;
  }
  const key = registrationKey(row[colOf(header, "COD_INMATRICULARE")]!);
  if (key === undefined || !candidateKeys.has(key)) continue;
  const list = branchesOf.get(key) ?? [];
  list.push({ row });
  branchesOf.set(key, list);
}

// Representatives with a locality first, so the people shown first are the ones a namesake can be told apart by.
for (const list of repsOf.values()) {
  const placed = (r: { row: Row }): number => {
    if (r.row[colOf(repsHeader, "LOCALITATE")]!.trim() === "") return 2;
    const country = fold(r.row[colOf(repsHeader, "TARA")]!);
    return isEntity(r.row[colOf(repsHeader, "PERSOANA_IMPUTERNICITA")]!) || (country !== "" && country !== "romania") ? 1 : 0;
  };
  list.sort((a, b) => placed(a) - placed(b));
}

// ------------------------------------------------------------------ 3. the choice

type Chosen = { readonly slot: Slot; readonly index: number; readonly candidate: Candidate; readonly name: string };
const chosen: Chosen[] = [];
const taken = new Set<string>();
const usedCuis = new Set<number>();
const missing: string[] = [];
for (const slot of SLOTS) {
  let picked = 0;
  for (const candidate of best.get(slot.id)!) {
    if (picked === slot.names.length) break;
    if (taken.has(candidate.regKey) || (candidate.cui !== 0 && usedCuis.has(candidate.cui))) continue;
    const repRows = repsOf.get(candidate.regKey) ?? [];
    if (slot.reps === true && repRows.length === 0) continue;
    if (slot.place !== undefined && !repRows.some((r) => r.row[colOf(repsHeader, "LOCALITATE")]!.trim() !== "" && !isEntity(r.row[colOf(repsHeader, "PERSOANA_IMPUTERNICITA")]!) && ["", "romania"].includes(fold(r.row[colOf(repsHeader, "TARA")]!)))) continue;
    if (slot.caen === true && (caenOf.get(candidate.regKey)?.length ?? 0) === 0) continue;
    if (slot.status === undefined && (statusOf.get(candidate.regKey) ?? []).some((s) => s.row[colOf(statusHeader, "COD")] === "1084")) continue;
    taken.add(candidate.regKey);
    if (candidate.cui !== 0) usedCuis.add(candidate.cui);
    chosen.push({ slot, index: picked, candidate, name: slot.names[picked]! });
    picked++;
  }
  if (picked < slot.names.length) missing.push(`slot ${slot.id}: found ${picked} of ${slot.names.length} (${best.get(slot.id)!.length} candidates)`);
}
if (missing.length > 0) fail(missing.join("\n"));
console.error(`chosen ${chosen.length} companies`);

// ------------------------------------------------------------------ 4. invented identities

type Invented = {
  readonly chosen: Chosen;
  readonly cui: number;
  readonly name: string;
  readonly reg: Reg;
  readonly newForm: string;
  readonly oldForm: string;
  readonly people: { readonly surname: string; readonly given: string; readonly full: string }[];
  /** Where the first representative lives, when a test needs two namesakes told apart. */
  home?: readonly [string, string];
};

const SHARED_PERSON = "POPESCU ANA";

let counter = 0;
const invented: Invented[] = chosen.map((c) => {
  counter++;
  const real = regOf(c.candidate.row[colOf(firmeHeader, "COD_INMATRICULARE")]!)!;
  const reg = inventedReg(real, c.candidate.regKey);
  const reps = (repsOf.get(c.candidate.regKey) ?? []).slice(0, MAX_REPS);
  const members = (membersOf.get(c.candidate.regKey) ?? []).slice(0, MAX_REPS);
  const people = [...reps, ...members].map((_, i) => personName(`${c.candidate.regKey}/${c.name}/${i}`));
  const cui = c.candidate.cui === 0 ? 0 : cuiOf(counter);
  return { chosen: c, cui, name: c.name, reg, newForm: regText(reg, "new"), oldForm: regText(reg, "old"), people };
});
// Ana Popescu administers one company and Ana-Maria Popescu another, and a third, struck-off one has an Ana Popescu as its liquidator: the namesake case.
const namesakes = [invented.find((i) => i.chosen.slot.id === "administrator-place" && i.chosen.index === 0), invented.find((i) => i.chosen.slot.id === "administrator-place" && i.chosen.index === 1), invented.find((i) => i.chosen.slot.id === "struck-off")];
for (const [n, firm] of namesakes.entries()) {
  if (firm === undefined || firm.people.length === 0) continue;
  firm.people[0] = { surname: "POPESCU", given: n === 1 ? "ANA-MARIA" : "ANA", full: n === 1 ? "POPESCU ANA-MARIA" : SHARED_PERSON };
  firm.home = HOMES[n === 0 ? 1 : n === 1 ? 2 : 0]!;
}
// The families' company names are the representative's name, as the register writes them.
const withFamilyNames = invented.map((i) => {
  const form = i.chosen.candidate.row[colOf(firmeHeader, "FORMA_JURIDICA")]!.trim();
  if (form === "SRL" || form === "SA") return { ...i, name: i.name.replace(/ (SRL|SA)$/, ` ${form}`) };
  if (i.chosen.slot.forms[0] === "IF") {
    const p = i.people[0]!;
    return { ...i, name: `${p.surname} ${p.given.charAt(0)}. ${p.given} ${i.chosen.name}` };
  }
  if (i.chosen.slot.id === "pfa" || i.chosen.slot.id === "ii") {
    const p = personName(`${i.chosen.candidate.regKey}/self`);
    return { ...i, name: `${p.full} ${i.chosen.name}` };
  }
  return i;
});

// ------------------------------------------------------------------ 5. the register files

/**
 * A real row's register number with the invented serial, in the form the real row used, except for one company in
 * three, whose rows in the other files are written in the other form (the real files mix the two, and the server
 * must join them by the number, not by its spelling).
 */
const regLike = (realText: string, firm: Invented): string => {
  const real = regOf(realText);
  if (real === undefined) return realText;
  const crossed = hashNum(`${firm.chosen.candidate.regKey}/cross`, 3) === 0;
  return regText({ ...firm.reg, style: crossed ? (real.style === "old" ? "new" : "old") : real.style });
};

const firmeRows: Row[] = [];
const repRows: Row[] = [];
const caenRows: Row[] = [];
const statusRows: Row[] = [];
const memberRows: Row[] = [];
const branchRows: Row[] = [];

const house = (seed: string): string => String(1 + hashNum(seed, 140));

for (const firm of withFamilyNames) {
  const { candidate } = firm.chosen;
  const row = candidate.row;
  const get = (name: string): string => row[colOf(firmeHeader, name)]!;
  const key = candidate.regKey;
  const seed = `${firm.name}|${key}`;
  const out = [...row];
  const set = (name: string, value: string): void => void (out[colOf(firmeHeader, name)] = value);
  const realReg = get("COD_INMATRICULARE");
  const regStyle = regOf(realReg)!.style;
  const written = regText({ ...firm.reg, style: regStyle });
  set("DENUMIRE", firm.name);
  set("CUI", String(firm.cui));
  set("COD_INMATRICULARE", written);
  set("EUID", get("EUID").trim() === "" ? "" : `ROONRC.${written}`);
  const month = String(1 + hashNum(`${seed}/m`, 12)).padStart(2, "0");
  const day = String(1 + hashNum(`${seed}/d`, 28)).padStart(2, "0");
  set("DATA_INMATRICULARE", `${day}/${month}/${firm.reg.year}`);
  if (get("ADR_DEN_STRADA").trim() !== "") set("ADR_DEN_STRADA", pick(STREETS, `${seed}/street`));
  if (get("ADR_NR_STRADA").trim() !== "") set("ADR_NR_STRADA", house(`${seed}/no`));
  for (const col of ["ADR_BLOC", "ADR_SCARA", "ADR_ETAJ", "ADR_APARTAMENT", "ADR_COD_POSTAL"]) if (get(col).trim() !== "") set(col, scramble(get(col), seed));
  if (get("ADR_COMPLETARE").trim() !== "") set("ADR_COMPLETARE", "Corp C2");
  if (get("WEB").trim() !== "") set("WEB", `www.${fold(firm.name).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}.example.com`);
  firmeRows.push(out);

  for (const [i, r] of (repsOf.get(key) ?? []).slice(0, MAX_REPS).entries()) {
    const o = [...r.row];
    const p = firm.people[i]!;
    const real = r.row[colOf(repsHeader, "PERSOANA_IMPUTERNICITA")]!;
    const legalEntity = isEntity(real);
    o[colOf(repsHeader, "COD_INMATRICULARE")] = regLike(r.row[colOf(repsHeader, "COD_INMATRICULARE")]!, firm);
    o[colOf(repsHeader, "PERSOANA_IMPUTERNICITA")] = legalEntity ? `${pick(INSOLVENCY, `${seed}/${i}/e`)} IPURL` : p.full;
    if (r.row[colOf(repsHeader, "LOCALITATE")]!.trim() !== "") {
      const abroad = r.row[colOf(repsHeader, "TARA")]!.trim() !== "" && fold(r.row[colOf(repsHeader, "TARA")]!) !== "romania";
      const home = i === 0 && firm.home !== undefined ? firm.home : pick(HOMES, `${seed}/${i}/home`);
      o[colOf(repsHeader, "LOCALITATE")] = abroad ? "Orașul Demo" : home[0];
      o[colOf(repsHeader, "JUDET")] = abroad ? "" : home[1];
    }
    if (r.row[colOf(repsHeader, "JUDET_NASTERE")]!.trim() !== "") o[colOf(repsHeader, "JUDET_NASTERE")] = pick(HOMES, `${seed}/${i}/bj`)[1];
    if (r.row[colOf(repsHeader, "DATA_NASTERE")]!.trim() !== "") {
      o[colOf(repsHeader, "DATA_NASTERE")] = `${String(1 + hashNum(`${seed}/${i}/bd`, 28)).padStart(2, "0")}/${String(1 + hashNum(`${seed}/${i}/bm`, 12)).padStart(2, "0")}/${1950 + hashNum(`${seed}/${i}/by`, 45)}`;
      o[colOf(repsHeader, "LOCALITATE_NASTERE")] = `${pick(BIRTHPLACES, `${seed}/${i}/bp`)},${pick(COUNTIES_FOR_BIRTH, `${seed}/${i}/bc`)}`;
    }
    repRows.push(o);
  }
  for (const [i, r] of (membersOf.get(key) ?? []).slice(0, MAX_REPS).entries()) {
    const o = [...r.row];
    o[colOf(membersHeader, "COD_INMATRICULARE")] = regLike(r.row[colOf(membersHeader, "COD_INMATRICULARE")]!, firm);
    o[colOf(membersHeader, "NUME")] = firm.people[i]!.full;
    o[colOf(membersHeader, "DATA_NASTERE")] = `${String(1 + hashNum(`${seed}/${i}/bd`, 28)).padStart(2, "0")}/${String(1 + hashNum(`${seed}/${i}/bm`, 12)).padStart(2, "0")}/${1950 + hashNum(`${seed}/${i}/by`, 45)}`;
    if (r.row[colOf(membersHeader, "JUDET_NASTERE")]!.trim() !== "") o[colOf(membersHeader, "JUDET_NASTERE")] = pick(HOMES, `${seed}/${i}/bj`)[1];
    o[colOf(membersHeader, "LOCALITATE_NASTERE")] = `${pick(BIRTHPLACES, `${seed}/${i}/bp`)}, ${pick(COUNTIES_FOR_BIRTH, `${seed}/${i}/bc`)}`;
    memberRows.push(o);
  }
  for (const r of (caenOf.get(key) ?? []).slice(0, MAX_CAEN)) {
    const o = [...r.row];
    o[colOf(caenHeader, "COD_INMATRICULARE")] = regLike(r.row[colOf(caenHeader, "COD_INMATRICULARE")]!, firm);
    caenRows.push(o);
  }
  for (const r of statusOf.get(key) ?? []) {
    const o = [...r.row];
    o[colOf(statusHeader, "COD_INMATRICULARE")] = regLike(r.row[colOf(statusHeader, "COD_INMATRICULARE")]!, firm);
    statusRows.push(o);
  }
  for (const [i, r] of (branchesOf.get(key) ?? []).entries()) {
    const o = [...r.row];
    o[colOf(branchHeader, "COD_INMATRICULARE")] = regLike(r.row[colOf(branchHeader, "COD_INMATRICULARE")]!, firm);
    if (r.row[colOf(branchHeader, "DENUMIRE_SUCURSALA")]!.trim() !== "") o[colOf(branchHeader, "DENUMIRE_SUCURSALA")] = `${firm.name.replace(/ (SRL|SA)$/, "")} FILIALA ${["TORINO", "LYON", "GRAZ"][i % 3]}`;
    if (r.row[colOf(branchHeader, "COD_FISCAL")]!.trim() !== "0" && r.row[colOf(branchHeader, "COD_FISCAL")]!.trim() !== "") o[colOf(branchHeader, "COD_FISCAL")] = String(cuiOf(900 + counter + i));
    if (r.row[colOf(branchHeader, "EUID")]!.trim() !== "") o[colOf(branchHeader, "EUID")] = `ROONRC.${regLike(r.row[colOf(branchHeader, "COD_INMATRICULARE")]!, firm)}`;
    branchRows.push(o);
  }
}

// The twin: the first Bucharest company's fiscal code under an older register number in another county, struck off after a transfer.
{
  const base = withFamilyNames.find((i) => i.chosen.slot.id === "bucharest-srl")!;
  const row = [...firmeRows[withFamilyNames.indexOf(base)]!];
  const twinReg: Reg = { ...base.reg, county: 23, year: base.reg.year - 6, serial: base.reg.serial + 11 };
  const written = regText(twinReg, "old");
  row[colOf(firmeHeader, "COD_INMATRICULARE")] = written;
  row[colOf(firmeHeader, "EUID")] = `ROONRC.${written}`;
  row[colOf(firmeHeader, "DATA_INMATRICULARE")] = `14/05/${twinReg.year}`;
  row[colOf(firmeHeader, "ADR_JUDET")] = "Ilfov";
  row[colOf(firmeHeader, "ADR_LOCALITATE")] = "Oraș Voluntari";
  firmeRows.push(row);
  statusRows.push([written, "1097"], [written, "1084"]);
  caenRows.push([written, "6201", "2"]);
}

// The nomenclatures: the whole list of statuses, and the CAEN classes in use plus a few found by words.
const statusNames = [...(await readFile(join(onrcDir, "n_stare_firma.csv"), "utf8")).split(/\r?\n/)].filter((l) => l !== "");
const usedCaen = new Set(caenRows.map((r) => r[1]!));
const mfRowsByFirm = new Map<number, Map<string, string[]>>();
const mainCaen = new Set<string>();

// ------------------------------------------------------------------ 6. the Ministry's files

const realCuiOf = new Map<number, number>(withFamilyNames.filter((i) => i.cui !== 0).map((i) => [i.cui, i.chosen.candidate.cui]));
const wantedReal = new Set([...realCuiOf.values()]);
const factors: readonly (readonly [bigint, bigint])[] = [[7n, 5n], [3n, 5n], [2n, 1n], [1n, 2n], [9n, 10n], [11n, 10n], [5n, 3n]];
const scaled = (value: string, factor: readonly [bigint, bigint]): string => {
  if (!/^-?\d+$/.test(value.trim())) return value;
  const n = BigInt(value);
  const [num, den] = factor;
  const magnitude = ((n < 0n ? -n : n) * num + den / 2n) / den;
  return (n < 0n ? -magnitude : magnitude).toString();
};

// An orphan: statements for a company with no register entry (registered after the snapshot).
const orphanCui = cuiOf(counter + 1);
const orphanReal = await (async () => {
  const path = (await mfFileOf(2025, "UU"))!;
  for await (const line of linesOf(path)) {
    const fields = line.split(",");
    const cui = Number(fields[0]);
    if (cui > 0 && !wantedReal.has(cui) && fields[1] !== "" && fields.slice(2).filter((f) => f !== "").length > 12) return cui;
  }
  return fail("no orphan row");
})();
realCuiOf.set(orphanCui, orphanReal);
wantedReal.add(orphanReal);

type MfOut = { year: number; kind: string; header: string; lines: string[]; stale: string[] };
const mfOut: MfOut[] = [];
for (const [yearText, kinds] of Object.entries(MF_PLAN)) {
  for (const kind of kinds) {
    const year = Number(yearText);
    const path = await mfFileOf(year, kind);
    if (path === undefined) fail(`no ${year} ${kind} file in ${mfDir}`);
    const { header, rows } = await mfRows(path!, wantedReal);
    const codes = header.split(",");
    const lines: string[] = [];
    const stale: string[] = [];
    for (const [inventedCui, realCui] of realCuiOf) {
      if (kind === "UU" && year !== 2025 && inventedCui === orphanCui) continue;
      if (kind === "BL_BS_SL" && inventedCui === orphanCui) continue;
      const fields = rows.get(realCui);
      if (fields === undefined) continue;
      const factor = factors[hashNum(`factor|${inventedCui}`, factors.length)]!;
      // The last column is the number of employees in an abridged or full statement: people, not lei.
      const employeesAt = kind === "UU" || kind === "BL_BS_SL" ? codes.length - 1 : -1;
      const out = fields.map((f, i) => {
        if (i === 0) return String(inventedCui);
        if (i === 1) return f;
        return i === employeesAt ? f : scaled(f, factor);
      });
      lines.push(out.join(","));
      stale.push(out.map((f, i) => (i < 2 || i === employeesAt ? f : scaled(f, [7n, 1n]))).join(","));
      if (year === 2025 && kind === "UU") {
        const caen = fields[1]!.trim();
        if (/^\d{1,4}$/.test(caen)) mainCaen.add(caen.padStart(4, "0"));
      }
      const held = mfRowsByFirm.get(inventedCui) ?? new Map<string, string[]>();
      held.set(`${year} ${kind}`, out);
      mfRowsByFirm.set(inventedCui, held);
    }
    // Rows are written in fiscal-code order, as the real files are not: the loader must not depend on it.
    const order = (a: string, b: string): number => Number(a.split(",")[0]) - Number(b.split(",")[0]);
    lines.sort(order);
    stale.sort(order);
    mfOut.push({ year, kind, header, lines, stale });
  }
}
for (const caen of mainCaen) usedCaen.add(caen);

// The CAEN nomenclature: every row of the classes in use, and the rows of a few classes the tests look up by words.
const caenLines: string[] = [];
{
  let header = "";
  const classes = new Set<string>([...usedCaen, "6201", "1071", "4711"]);
  for await (const line of linesOf(join(onrcDir, "n_caen.csv"))) {
    if (header === "") {
      header = line;
      continue;
    }
    const fields = line.split("^");
    const words = fold(fields[5] ?? "");
    if (classes.has((fields[4] ?? "").trim()) || ((words.includes("software") || words.includes("brutarie") || words.includes("panificatie")) && Number(fields[6]) >= 2)) caenLines.push(line);
  }
  caenLines.unshift(header);
}

// ------------------------------------------------------------------ 7. the catalogue answers

type CkanResource = { id: string; name: string; url: string; last_modified?: string | null; created?: string | null; size?: number | null; format?: string | null };
type CkanDataset = { name: string; title: string; metadata_created: string; license_title: string; license_url?: string; resources: CkanResource[] };

const shape = (d: Record<string, unknown>, resources: CkanResource[]): CkanDataset => ({
  name: d["name"] as string,
  title: d["title"] as string,
  metadata_created: d["metadata_created"] as string,
  license_title: d["license_title"] as string,
  ...(d["license_url"] ? { license_url: d["license_url"] as string } : {}),
  resources,
});
const shapeResource = (r: Record<string, unknown>): CkanResource => ({
  id: r["id"] as string,
  name: r["name"] as string,
  url: r["url"] as string,
  last_modified: (r["last_modified"] as string | null) ?? null,
  created: (r["created"] as string | null) ?? null,
  size: (r["size"] as number | null) ?? null,
  format: (r["format"] as string | null) ?? null,
});

const index: Record<string, string> = {};
const writes: { path: string; content: string | Buffer }[] = [];
const out = (path: string, content: string | Buffer): void => void writes.push({ path, content });

const onrcAnswer = JSON.parse(await readFile(join(probeDir, "ckan-onrc.json"), "utf8")) as { result: { results: Record<string, unknown>[] } };
const onrcDatasets = onrcAnswer.result.results
  .filter((d) => ["firme-04-11-2026", "nomenclatoare-04-11-2026", "firme-19-10-2026", "nomenclatoare-19-10-2026"].includes(d["name"] as string))
  .map((d) => shape(d, (d["resources"] as Record<string, unknown>[]).map(shapeResource)));
const ONRC_FILE_OF: Readonly<Record<string, string>> = {
  "OD_FIRME.CSV": "od_firme.csv",
  "OD_REPREZENTANTI_LEGALI.CSV": "od_reprezentanti_legali.csv",
  "OD_STARE_FIRMA.CSV": "od_stare_firma.csv",
  "OD_CAEN_AUTORIZAT.CSV": "od_caen_autorizat.csv",
  "OD_REPREZENTANTI_IF.CSV": "od_reprezentanti_if.csv",
  "OD_SUCURSALE_ALTE_STATE_MEMBRE.CSV": "od_sucursale_alte_state_membre.csv",
  "N_STARE_FIRMA.CSV": "n_stare_firma.csv",
  "N_CAEN.CSV": "n_caen.csv",
};
for (const d of onrcDatasets) {
  // Only the newest snapshot's files exist: a download of an older one fails, which the tests count on.
  if (!d.name.endsWith("04-11-2026")) continue;
  for (const r of d.resources) {
    const file = ONRC_FILE_OF[r.name.toUpperCase()];
    if (file !== undefined) index[r.url] = `onrc/${file}`;
  }
}
out("ckan-onrc.json", `${JSON.stringify({ help: "", success: true, result: { count: onrcDatasets.length, results: onrcDatasets } }, null, 2)}\n`);

const mfAnswer = JSON.parse(await readFile(join(probeDir, "ckan-mf.json"), "utf8")) as { result: { results: Record<string, unknown>[] } };
const mfDatasets: CkanDataset[] = [];
const dataResources = new Map<string, { resource: CkanResource; published: string }[]>();
for (const d of mfAnswer.result.results) {
  const name = d["name"] as string;
  if (!MF_DATASETS.has(name)) continue;
  const datasetYear = Number(/20\d\d/.exec(name)![0]);
  const kept: CkanResource[] = [];
  for (const raw of d["resources"] as Record<string, unknown>[]) {
    const r = shapeResource(raw);
    if (name.startsWith("date_de_identificare")) {
      kept.push(r);
      continue;
    }
    const kind = kindOf(r.name);
    if (kind === undefined) {
      kept.push(r);
      continue;
    }
    const year = yearOfFile(r.name, datasetYear);
    if (!(MF_PLAN[year] ?? []).includes(kind)) continue;
    if (WITHOUT_COLUMN_LIST.has(r.name)) continue;
    kept.push(r);
    if (r.name.toLowerCase().endsWith(".csv")) {
      const bytes = await readFile(join(probeDir, "cols", r.name));
      out(`mf/columns/${r.name}`, bytes);
      index[r.url] = `mf/columns/${r.name}`;
    } else {
      const key = `${year} ${kind}`;
      dataResources.set(key, [...(dataResources.get(key) ?? []), { resource: r, published: r.last_modified ?? r.created ?? "" }]);
    }
  }
  mfDatasets.push(shape(d, kept));
}
for (const [key, list] of dataResources) {
  const [year, kind] = key.split(" ") as [string, string];
  const sorted = [...list].sort((a, b) => b.published.localeCompare(a.published));
  for (const [i, { resource }] of sorted.entries()) index[resource.url] = `mf/${year}-${kind}${i === 0 ? "" : `-stale${i}`}.txt`;
}
out("ckan-mf.json", `${JSON.stringify({ help: "", success: true, result: { count: mfDatasets.length, results: mfDatasets } }, null, 2)}\n`);

for (const f of mfOut) {
  const files = [...dataResources.entries()].find(([k]) => k === `${f.year} ${f.kind}`);
  if (files === undefined) continue;
  const text = (lines: string[]): string => [f.header, ...lines].map((l) => l + CRLF).join("");
  out(`mf/${f.year}-${f.kind}.txt`, text(f.lines));
  for (let i = 1; i < files[1].length; i++) out(`mf/${f.year}-${f.kind}-stale${i}.txt`, text(f.stale));
}

out("files.json", `${JSON.stringify(Object.fromEntries(Object.entries(index).sort(([a], [b]) => a.localeCompare(b))), null, 2)}\n`);

// ------------------------------------------------------------------ 8. write

out("onrc/od_firme.csv", caretFile(firmeHeader, firmeRows));
out("onrc/od_reprezentanti_legali.csv", caretFile(repsHeader, repRows));
out("onrc/od_stare_firma.csv", caretFile(statusHeader, statusRows));
out("onrc/od_caen_autorizat.csv", caretFile(caenHeader, caenRows));
out("onrc/od_reprezentanti_if.csv", caretFile(membersHeader, memberRows));
out("onrc/od_sucursale_alte_state_membre.csv", caretFile(branchHeader, branchRows));
out("onrc/n_stare_firma.csv", BOM + statusNames.map((l) => (l.charCodeAt(0) === 0xfeff ? l.slice(1) : l) + CRLF).join(""));
out("onrc/n_caen.csv", BOM + caenLines.map((l) => l + CRLF).join(""));

await rm(join(outDir, "onrc"), { recursive: true, force: true });
await rm(join(outDir, "mf"), { recursive: true, force: true });
for (const { path, content } of writes) {
  const target = join(outDir, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}
console.error(`wrote ${writes.length} files to ${outDir}; ${withFamilyNames.length} companies, ${mfRowsByFirm.size} with statements`);
