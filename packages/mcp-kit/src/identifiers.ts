/**
 * Identifiers a person types and a model copies, checked by their own check
 * digits, so a transposed digit fails before a document is issued to the wrong
 * company or money is sent to the wrong account. Pure functions; a server wires
 * them into its argument schemas and its domain rules.
 */

export type Checked = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string };

const ok = (value: string): Checked => ({ ok: true, value });
const no = (reason: string): Checked => ({ ok: false, reason });

/** The weighted sum of `digits` against `key`, digit by digit from the left. */
const weighted = (digits: string, key: string): number =>
  [...digits].reduce((sum, d, i) => sum + Number(d) * Number(key[i]), 0);

/**
 * A Romanian fiscal code (CIF / CUI), with or without the `RO` VAT prefix: 2 to
 * 10 digits, the last a control digit computed with the key 753217532 over the
 * others, right-aligned. `value` is the digits alone.
 */
export const romanianCif = (text: string): Checked => {
  const digits = text.trim().toUpperCase().replace(/^RO/, "").trim();
  if (!/^[1-9][0-9]{1,9}$/.test(digits)) return no(`"${text}" is not a Romanian fiscal code: 2 to 10 digits, optionally after RO`);
  const body = digits.slice(0, -1).padStart(9, "0");
  const control = ((weighted(body, "753217532") * 10) % 11) % 10;
  return control === Number(digits.at(-1)) ? ok(digits) : no(`"${text}" fails its control digit (a digit is wrong or two are swapped)`);
};

const isLeap = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/** Whether `year`, `month`, `day` is a real calendar date, leap years honoured. */
const isDate = (year: number, month: number, day: number): boolean => {
  if (month < 1 || month > 12 || day < 1) return false;
  const days = [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  return day <= days;
};

/**
 * The county or sector codes (digits 8 and 9) of a CNP: 01-46 the counties and Bucharest with its sectors 1-6, 47 and 48
 * the former sectors 7 and 8 (abolished, still on old CNPs), 51 and 52 two later counties, and 70, the single code that
 * replaces the county once the integrated information system issues it. Source: ro.wikipedia.org, "Cod numeric personal
 * (Romania)".
 */
const isCountyCode = (code: number): boolean => (code >= 1 && code <= 48) || code === 51 || code === 52 || code === 70;

/**
 * What a CNP's digits say beyond its control digit, which a random 13-digit run passes about one time in eleven: digit 1
 * is the sex and century (1 and 2 are 1900-1999, 3 and 4 are 1800-1899, 5 and 6 are 2000-2099, 7 and 8 are residents
 * with no century of their own, so either of the two later ones will do), digits 2-7 a real birth date for that century
 * and digits 8-9 a county code. The date is not tested against today.
 */
const hasCnpStructure = (digits: string): boolean => {
  const sex = Number(digits[0]);
  const year = Number(digits.slice(1, 3));
  const month = Number(digits.slice(3, 5));
  const day = Number(digits.slice(5, 7));
  if (!isCountyCode(Number(digits.slice(7, 9)))) return false;
  if (sex === 1 || sex === 2) return isDate(1900 + year, month, day);
  if (sex === 3 || sex === 4) return isDate(1800 + year, month, day);
  if (sex === 5 || sex === 6) return isDate(2000 + year, month, day);
  return isDate(1900 + year, month, day) || isDate(2000 + year, month, day);
};

/**
 * A Romanian personal numeric code (CNP): 13 digits, the last a control digit computed with the key 279146358279 (a
 * remainder of 10 counts as 1), and the structure a real one has: a sex and century digit, a real birth date for that
 * century and a county code (the control digit alone is passed by one 13-digit run in eleven, so a long invoice number
 * would pass as a person's code).
 *
 * A code starting with 9 is not a CNP but a NIF, the id ANAF gives a person without one; it shares the control digit and
 * is checked by that alone, as it always was, so a caller that accepts both needs no second function.
 */
export const cnp = (text: string): Checked => {
  const digits = text.trim();
  if (!/^[1-9][0-9]{12}$/.test(digits)) return no("a CNP is 13 digits");
  const remainder = weighted(digits.slice(0, 12), "279146358279") % 11;
  const control = remainder === 10 ? 1 : remainder;
  if (control !== Number(digits[12])) return no("the CNP fails its control digit");
  if (digits[0] !== "9" && !hasCnpStructure(digits)) return no("the CNP's birth date or county code is not real");
  return ok(digits);
};

/** The remainder of a long decimal string modulo 97, a few digits at a time. */
const mod97 = (numeric: string): number => [...numeric].reduce((rest, d) => (rest * 10 + Number(d)) % 97, 0);

/**
 * An IBAN (ISO 13616): a country code, two check digits and up to 30 letters or
 * digits, whose rearrangement is 1 modulo 97. Spaces are ignored; `value` is
 * the IBAN without them, in capitals.
 */
export const iban = (text: string): Checked => {
  const compact = text.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/.test(compact)) return no(`"${text}" is not shaped like an IBAN`);
  const numeric = [...`${compact.slice(4)}${compact.slice(0, 4)}`].map((c) => (/[A-Z]/.test(c) ? String(c.charCodeAt(0) - 55) : c)).join("");
  return mod97(numeric) === 1 ? ok(compact) : no(`"${text}" fails its IBAN check digits (a character is wrong or two are swapped)`);
};
