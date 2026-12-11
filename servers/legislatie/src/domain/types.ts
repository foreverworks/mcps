/**
 * The shapes every layer shares: an act as the Portal Legislativ lists it, and
 * one form of an act (its latest consolidation, an earlier one, or the basic
 * text) parsed into its outline and articles. Plain data, no behaviour.
 *
 * Dates are ISO calendar dates (YYYY-MM-DD). Article numbers are canonical
 * text: the digits, then `^` and the insertion index for an inserted article
 * ("6", "6^1", "292^3"), exactly as `articleNumber` (domain/articles.ts)
 * writes them.
 */

/** An act as the portal's search lists it. */
export type ActSummary = {
  /** The portal's document id: https://legislatie.just.ro/Public/DetaliiDocument/<docId>. */
  readonly docId: number;
  /** The act's type as the portal writes it: LEGE, ORDONANȚĂ DE URGENȚĂ, HOTĂRÂRE, COD, DECIZIE ... */
  readonly type: string;
  /** The act's number as text ("227"); "0" when the act has none (a code published as its own document). */
  readonly number: string;
  /** The title, whitespace collapsed, without the issuer and publication lines that follow it. */
  readonly title: string;
  readonly issuer: string;
  /** Where it was published: "Monitorul Oficial", ... */
  readonly publication: string;
  /** The year the act is dated, read from the date its title carries; undefined when the title has none. */
  readonly year: number | undefined;
  /** The portal's DataVigoare: the day the act (in its first form) came into force. */
  readonly inForceFrom: string | undefined;
  /** The canonical page of the act on the portal. */
  readonly url: string;
};

/** One consolidation of an act: the portal's document id for that form and the day it was consolidated to. */
export type Version = { readonly docId: number; readonly consolidatedOn: string };

/** Which form of the act a parsed page holds. */
export type Form =
  /** A consolidation: the act with every amendment up to `consolidatedOn` worked in. */
  | { readonly kind: "consolidated"; readonly consolidatedOn: string }
  /** The text as first published (or republished), with no amendment worked in. */
  | { readonly kind: "basic" };

/** The divisions an act is organised in, outermost first. */
export const DIVISION_KINDS = ["part", "book", "title", "chapter", "section", "subsection", "annex"] as const;
export type DivisionKind = (typeof DIVISION_KINDS)[number];

/** One division of the outline: "Titlul II · Impozitul pe profit", with the articles it holds. */
export type Division = {
  readonly kind: DivisionKind;
  /** The division's label as the act writes it: "Titlul II", "Capitolul I", "Secţiunea a 2-a", "Anexa nr. 1". */
  readonly label: string;
  /** Its name, "" when it has none. */
  readonly name: string;
  /** Nesting depth, 0 for the outermost. */
  readonly depth: number;
  /** The first and last article it holds; undefined when it holds none (an annex, an empty heading). */
  readonly firstArticle: string | undefined;
  readonly lastArticle: string | undefined;
};

/** One article, as plain text a reader can quote. */
export type Article = {
  /** Canonical number: "6", "6^1". */
  readonly number: string;
  /** The label as the act writes it: "Articolul 6^1". */
  readonly label: string;
  /** The article's heading ("Definiţii"), "" when it has none. */
  readonly heading: string;
  /**
   * The body: one line per paragraph, with its marker kept ("(1) ...", "a) ...",
   * "1. ...", "- ..."), nested items indented by two spaces per level. No
   * amendment note is mixed in.
   */
  readonly text: string;
  /** The amendment notes attached to the article or to any of its parts, in document order, as plain text. */
  readonly notes: readonly string[];
  /** The labels of the divisions that hold it, outermost first: ["Titlul II", "Capitolul I"]. */
  readonly path: readonly string[];
  /** Its position among the act's articles, from 0. Ranges ("38-39") are taken by position. */
  readonly ordinal: number;
};

/** An annex: its label, name and body as plain text. */
export type Annex = { readonly label: string; readonly name: string; readonly text: string };

/** One form of one act, parsed. */
export type LegalDocument = {
  /** The document id the page was read from. */
  readonly docId: number;
  /** The act's title as the page heads it, whitespace collapsed. */
  readonly title: string;
  readonly form: Form;
  /** Every consolidation the page lists, newest first; empty for an act never consolidated. */
  readonly versions: readonly Version[];
  /** Text before the first article (the enacting formula), "" when there is none. */
  readonly preamble: string;
  readonly outline: readonly Division[];
  readonly articles: readonly Article[];
  readonly annexes: readonly Annex[];
};
