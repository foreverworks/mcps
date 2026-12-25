import { dateAt } from "./dates.js";
import { fail, inputError } from "./errors.js";
import { folded } from "./messages.js";

/**
 * Which fields a document request ("Solicitări informații") takes, per
 * type. Pure.
 *
 * The rules are the request form's own (its step 2, on spv.anaf.ro): which
 * fields it shows for a type, which it requires, and the checks its
 * validators run. Which types an identity may request is the portal's live
 * list (list_document_types), never this table.
 */
export type RequestField = "year" | "month" | "registration_number" | "pui" | "month_range";

/** The types the form asks no reporting year for. */
const NO_YEAR = [
  "C168",
  "D112Contrib",
  "DATE IDENTIFICARE",
  "Duplicat Recipisa",
  "Fisa Rol Completa",
  "Fisa Rol Simplificata",
  "Istoric Spatiu Virtual",
  "Istoric bilant",
  "Istoric declaratii PF",
  "Nota obligatiilor de plata",
  "Obligatii de plata",
  "Reprezentanti SPV",
  "Rezumat Fisa Rol cu XLS atasat",
  "Situatie Sintetica",
  "VECTOR FISCAL",
  "Venituri Formular Banca",
];

/** The types the form asks no reporting month for. */
const NO_MONTH = [
  "Bilant anual",
  "Bilant semestrial",
  "C168",
  "D101",
  "D106",
  "D112Contrib",
  "D120",
  "D130",
  "D205",
  "D392",
  "D393",
  "DATE IDENTIFICARE",
  "Duplicat Recipisa",
  "Duplicat declaratie unica",
  "Fisa Rol Completa",
  "Fisa Rol Simplificata",
  "Istoric Spatiu Virtual",
  "Istoric bilant",
  "Istoric declaratii",
  "Istoric declaratii PF",
  "Neconcordante D394",
  "Nota obligatiilor de plata",
  "Obligatii de plata",
  "Reprezentanti SPV",
  "Rezumat Fisa Rol cu XLS atasat",
  "Situatie Sintetica",
  "VECTOR FISCAL",
  "Venituri Formular Banca",
];

/** The first reporting year the form takes, where it is not 2011. */
const FIRST_YEAR: Readonly<Record<string, number>> = {
  "Bilant semestrial": 2012,
  D106: 2013,
  D180: 2014,
  D205: 2012,
  D208: 2012,
  D311: 2012,
  "Duplicat declaratie unica": 2018,
  "Neconcordante D394": 2016,
};
const DEFAULT_FIRST_YEAR = 2011;

const REGISTRATION_TYPES = ["Duplicat Recipisa"];
const RANGE_TYPES = ["Neconcordante D394"];
/** The types a company may narrow to a secondary office (the form's `cuiSediuSecundar`, this server's `pui`). */
const SECONDARY_OFFICE_TYPES = ["Fisa Rol Completa", "Fisa Rol Simplificata", "Rezumat Fisa Rol cu XLS atasat"];

const among = (names: readonly string[], type: string): boolean => names.some((n) => folded(n) === folded(type));

const firstYearOf = (type: string): number => Object.entries(FIRST_YEAR).find(([name]) => folded(name) === folded(type))?.[1] ?? DEFAULT_FIRST_YEAR;

export type TypeRule = {
  /** Fields the request must carry. */
  readonly requires: readonly RequestField[];
  /** Fields it may carry. */
  readonly accepts: readonly RequestField[];
  readonly note?: string;
};

/** What `type` takes, for an identity that is a company (`company`) or a person. */
export const ruleFor = (type: string, company: boolean): TypeRule => {
  const year = !among(NO_YEAR, type);
  const month = !among(NO_MONTH, type);
  const registration = among(REGISTRATION_TYPES, type);
  const range = among(RANGE_TYPES, type);
  const office = company && among(SECONDARY_OFFICE_TYPES, type);
  const requires: RequestField[] = [...(year ? (["year"] as const) : []), ...(month ? (["month"] as const) : []), ...(registration ? (["registration_number"] as const) : []), ...(range ? (["month_range"] as const) : [])];
  const notes = [
    ...(year ? [`year from ${firstYearOf(type)} to the current one`] : []),
    ...(folded(type) === "duplicat declaratie unica" ? ["year is the REPORTING year: 2025 returns the return filed in 2025, about 2024's income"] : []),
    ...(folded(type) === "d208" ? ["month 6 or 12"] : []),
    ...(registration ? ["registration_number is the filing's index, digits only (INTERNT-<index>-<year> is read as its index)"] : []),
    ...(office ? ["pui is a secondary office's CUI (2 to 10 digits), to narrow the record to it"] : []),
  ];
  return { requires, accepts: [...requires, ...(office ? (["pui"] as const) : [])], ...(notes.length > 0 ? { note: notes.join("; ") } : {}) };
};

export type RequestArgs = {
  readonly year?: number | undefined;
  readonly month?: number | undefined;
  readonly registrationNumber?: string | undefined;
  readonly pui?: string | undefined;
  readonly monthFrom?: number | undefined;
  readonly monthTo?: number | undefined;
};

/** What the form will be sent with: only the fields the type shows. */
export type RequestFields = {
  readonly year?: number;
  readonly month?: number;
  readonly registrationNumber?: string;
  /** A secondary office's CUI (the form's `cuiSediuSecundar`). */
  readonly secondaryOffice?: string;
  readonly monthFrom?: number;
  readonly monthTo?: number;
};

/** The calendar month a request is made in (Bucharest): the form refuses a period after it. */
export type Today = { readonly year: number; readonly month: number };

export const todayAt = (epochMs: number): Today => {
  const [year = "0", month = "0"] = dateAt(epochMs).split("-");
  return { year: Number(year), month: Number(month) };
};

const given = (args: RequestArgs): readonly RequestField[] => [
  ...(args.year !== undefined ? (["year"] as const) : []),
  ...(args.month !== undefined ? (["month"] as const) : []),
  ...(args.registrationNumber !== undefined ? (["registration_number"] as const) : []),
  ...(args.pui !== undefined ? (["pui"] as const) : []),
  ...(args.monthFrom !== undefined || args.monthTo !== undefined ? (["month_range"] as const) : []),
];

/** A filing's index as the form takes it: digits, or the INTERNT-<index>-<year> its registration number prints. */
const registrationOf = (text: string): string => {
  const t = text.trim();
  const index = /^INTERNT-(\d+)-\d{4}$/i.exec(t)?.[1] ?? t;
  if (!/^\d+$/.test(index)) fail(inputError(`registration_number must be digits (the filing's index) or INTERNT-<index>-<year>, not "${text}"`));
  if (index.length > 15) fail(inputError(`registration_number has ${index.length} digits; SPV's form takes at most 15`));
  return index;
};

/**
 * The fields to send for `type`, or an input failure naming what is missing,
 * not taken or out of the form's range. Nothing is sent to SPV until this
 * has passed.
 */
export const fieldsFor = (type: string, args: RequestArgs, context: { readonly today: Today; readonly company: boolean }): RequestFields => {
  const rule = ruleFor(type, context.company);
  const missing = rule.requires.filter((f) => !given(args).includes(f));
  if (missing.length > 0) fail(inputError(`"${type}" needs ${missing.join(", ")}${rule.note ? ` (${rule.note})` : ""}`));
  const extra = given(args).filter((f) => !rule.accepts.includes(f));
  if (extra.length > 0) {
    const pui = extra.includes("pui") && among(SECONDARY_OFFICE_TYPES, type) ? " (pui only narrows a company's record)" : "";
    fail(inputError(`"${type}" takes ${rule.accepts.length > 0 ? `only ${rule.accepts.join(", ")}` : "no fields"}; drop ${extra.join(", ")}${pui}`));
  }
  const { today } = context;
  const year = args.year;
  if (year !== undefined) {
    const first = firstYearOf(type);
    if (year < first || year > today.year) fail(inputError(`"${type}" takes a year from ${first} to ${today.year}, not ${year}`));
  }
  const month = args.month;
  if (month !== undefined) {
    const halfYears = folded(type) === "d208" || (folded(type) === "d394" && year === 2011);
    if (halfYears && month !== 6 && month !== 12) fail(inputError(`"${type}"${folded(type) === "d394" ? " for 2011" : ""} takes month 6 or 12, not ${month}`));
    if (year === today.year && month > today.month) fail(inputError(`${String(month).padStart(2, "0")}.${year} has not ended; the form takes a month up to ${String(today.month).padStart(2, "0")}.${today.year}`));
  }
  const { monthFrom, monthTo } = args;
  if (monthFrom !== undefined || monthTo !== undefined) {
    if (monthFrom === undefined || monthTo === undefined) return fail(inputError(`"${type}" needs both month_from and month_to`));
    if (monthFrom > monthTo) fail(inputError(`month_from ${monthFrom} is after month_to ${monthTo}`));
  }
  const office = args.pui?.trim();
  if (office !== undefined && !/^\d{2,10}$/.test(office)) fail(inputError(`pui must be a secondary office's CUI, 2 to 10 digits, not "${args.pui}"`));
  return {
    ...(year === undefined ? {} : { year }),
    ...(month === undefined ? {} : { month }),
    ...(args.registrationNumber === undefined ? {} : { registrationNumber: registrationOf(args.registrationNumber) }),
    ...(office === undefined ? {} : { secondaryOffice: office }),
    ...(args.monthFrom === undefined ? {} : { monthFrom: args.monthFrom }),
    ...(args.monthTo === undefined ? {} : { monthTo: args.monthTo }),
  };
};

/** A type as list_document_types shows it. */
export const typeView = (type: string, company: boolean) => {
  const rule = ruleFor(type, company);
  return { type, requires: rule.requires, accepts: rule.accepts, ...(rule.note === undefined ? {} : { note: rule.note }) };
};

/**
 * Types SPV generates only for a company (a CUI), although its form offers
 * them to a person as well: a request for a CNP is refused, "Notificare"
 * with "Raportul Notificare se genereaza doar pentru un CUI". Others
 * are learned from such a refusal and remembered (cui-only.json), never by
 * probing: some requests make real documents.
 */
export const KNOWN_CUI_ONLY: readonly string[] = ["Notificare"];

/** SPV's words for "this report is only for a company". */
export const saysCuiOnly = (message: string): boolean => /se genereaza doar pentru (un )?cui\b/.test(folded(message));

/** A type held back from a person's list, and why. */
export type CuiOnly = { readonly type: string; readonly source: "known" } | { readonly type: string; readonly source: "learned"; readonly learnedAtMs: number; readonly spvSaid: string };

/** The CUI-only types among `offered`, known first, then learned. */
export const cuiOnlyAmong = (offered: readonly string[], learned: Readonly<Record<string, CuiOnly>>): readonly CuiOnly[] =>
  offered.flatMap((type): CuiOnly[] => {
    if (KNOWN_CUI_ONLY.some((k) => folded(k) === folded(type))) return [{ type, source: "known" }];
    const l = learned[folded(type)];
    return l === undefined ? [] : [{ ...l, type }];
  });
