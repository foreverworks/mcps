import { romanianCif } from "@foreverworks/mcp-kit";

import { fail, inputError } from "./errors.js";

/**
 * A Romanian company's two identifiers: the fiscal code (CUI, also written
 * CIF, with or without "RO") and the trade register number.
 *
 * The register number has two forms. The old one, "J40/372/2002", is the
 * letter (J for companies, F for sole traders and family businesses, C for
 * cooperatives), the county's two-digit code, the number in that county's
 * register and the year. Since 2024 ONRC writes it as one run of digits,
 * "J2002000372404": the letter, the year, the number in six digits, the county
 * and a control digit. The open data mixes both, ANAF writes the new one, and
 * people still type the old one. Both become one key, the old form without
 * leading zeros ("J40/372/2002"), so either finds the company. Registrations
 * made in the national register since 2025 carry county 00. Pure.
 */

/** The fiscal code as a number, after its control digit is checked; refuses anything else. */
export const cuiOf = (text: string): number => {
  const checked = romanianCif(text);
  if (!checked.ok) return fail(inputError(checked.reason));
  return Number(checked.value);
};

const OLD = /^([JFC])\s*(\d{1,2})\s*\/\s*(\d{1,7})\s*\/\s*(\d{4})$/;
const NEW = /^([JFC])(\d{4})(\d{6})(\d{2})(\d)$/;

/** A register number in either form (or an EUID, "ROONRC.J2002000372404") as its key; undefined when it is neither. */
export const registrationKey = (text: string): string | undefined => {
  const t = text.trim().toUpperCase().replace(/^ROONRC\./, "").replace(/\s+/g, "");
  const old = OLD.exec(t);
  if (old !== null) return `${old[1]}${old[2]!.padStart(2, "0")}/${Number(old[3])}/${old[4]}`;
  const neu = NEW.exec(t);
  if (neu !== null) return `${neu[1]}${neu[4]}/${Number(neu[3])}/${neu[2]}`;
  return undefined;
};

/** What a person typed to name a company: a fiscal code or a register number. */
export type CompanyRef = { readonly kind: "cui"; readonly cui: number } | { readonly kind: "registration"; readonly key: string; readonly text: string };

/** Reads "14399840", "RO14399840", "J40/372/2002", "J2002000372404" or an EUID. */
export const companyRefOf = (text: string): CompanyRef => {
  const t = text.trim();
  if (/^[JFCjfc]/.test(t) || /^ROONRC\./i.test(t)) {
    const key = registrationKey(t);
    if (key === undefined) return fail(inputError(`"${text}" is not a trade register number: J40/372/2002 or J2002000372404`));
    return { kind: "registration", key, text: t };
  }
  return { kind: "cui", cui: cuiOf(t) };
};
