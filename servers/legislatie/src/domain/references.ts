import { foldName } from "./acts.js";

/**
 * How people cite an act by type, number and year ("OUG 44/2008", "Legea nr. 31 din 1990", "Ordinul președintelui
 * ANAF nr. 1783/2021"), as one value two citations of the same act share.
 */

/**
 * Who numbers the act. Each of these counts its own numbers within a year, so a number and a year name one act only
 * together with it: Law 44/2008 and OUG 44/2008 are two acts. "ordin" is an order that does not say whose it is.
 */
export type Series = "lege" | "oug" | "og" | "hg" | "omf" | "opanaf" | "ordin";
export type Reference = {
  readonly series: Series | undefined;
  readonly number: string;
  readonly year: number;
  /** What follows the year, folded: "procedura" in "OMF nr. 1365/2021, procedura", a document published with the act. "" for the act itself. */
  readonly rest: string;
};

const SERIES: readonly (readonly [RegExp, Series])[] = [
  [/^(?:legea?|l)$/, "lege"],
  [/^(?:oug|ordonanta de urgenta(?: a guvernului(?: romaniei)?)?)$/, "oug"],
  [/^(?:og|ordonanta(?: guvernului(?: romaniei)?)?)$/, "og"],
  [/^(?:hg|hotararea?(?: guvernului(?: romaniei)?)?)$/, "hg"],
  // The ministry's name changed (Finanțelor Publice, Finanțelor); its orders are one series.
  [/^(?:omfp?|ordin(?:ul)? (?:mfp?|ministrului finantelor(?: publice)?|ministerului finantelor(?: publice)?))$/, "omf"],
  [/^(?:opanaf|ordin(?:ul)? (?:anaf|presedintelui (?:anaf|agentiei nationale de administrare fiscala)))$/, "opanaf"],
  [/^ordin(?:ul)?$/, "ordin"],
];

/** The type's words, "nr.", the number (its thousands dotted or not), then the year after "/" or "din" with the day, and what follows. */
const CITED = /^(?<type>[\p{L}. ]*?)[\s.]*(?:\bnr\.?\s*)?(?<number>\d{1,3}(?:\.\d{3})+|\d{1,6})(?:\s*\/\s*|\s+din\s+(?:\d{1,2}\s+\p{L}+\s+)?|\s+)(?<year>\d{4})(?![\d/])(?<rest>[^]*)$/iu;

/** "O.U.G." and "O U G" are "OUG": letters that stand alone are read together. */
const initials = (folded: string): string => folded.replace(/(?<=\b\p{L}) (?=\p{L}\b)/gu, "");

/** The reference a text begins with; undefined when it does not. `series` is undefined when the text gives no type, or one not known here. */
export const referenceOf = (text: string): Reference | undefined => {
  const found = CITED.exec(text.normalize("NFC").trim())?.groups;
  if (found === undefined) return undefined;
  const type = initials(foldName(found["type"] ?? ""));
  return {
    series: SERIES.find(([pattern]) => pattern.test(type))?.[1],
    number: (found["number"] ?? "").replace(/\./g, "").replace(/^0+(?=\d)/, ""),
    year: Number(found["year"]),
    rest: foldName(found["rest"] ?? ""),
  };
};

export const sameReference = (a: Reference, b: Reference): boolean => a.series !== undefined && a.series !== "ordin" && a.series === b.series && a.number === b.number && a.year === b.year;
/** True when the two share a number and a year, whoever numbered them. */
export const sameNumber = (a: Reference, b: Reference): boolean => a.number === b.number && a.year === b.year;
