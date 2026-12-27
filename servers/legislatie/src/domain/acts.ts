/**
 * The codes people name rather than number, with the document id of each on the
 * Portal Legislativ, and how a caller's words for an act become a document id.
 *
 * A code's own page serves the code with every amendment worked in (the page
 * of a base id always shows the latest consolidation), so the id is the one
 * stable handle: it does not change when the code is amended. Some codes are a
 * document of their own beside the law that enacted them (the Codul fiscal is
 * 171282, Legea 227/2015 that enacted it is 171280); others are the act itself
 * (the Codul administrativ is OUG 57/2019, the Codul insolvenței Legea 85/2014).
 *
 * Every entry was read live on 2026-12-11: its page was fetched and the act's
 * heading on it checked against `title`. `scripts/check-codes.ts` does it again
 * by hand: run it when the portal looks changed, and before adding a code.
 */
import { fail, inputError } from "./errors.js";

/** A code people name rather than number: its names and its base document id on the portal. */
export type Code = {
  /** Stable key: "cod-fiscal". */
  readonly key: string;
  /** The code's name: "Codul fiscal". */
  readonly name: string;
  /** The act that carries it: "Legea nr. 227/2015". */
  readonly act: string;
  /** Every way people name it, folded (lower case, no diacritics). */
  readonly aliases: readonly string[];
  /** The base document id: its page always serves the latest consolidation. */
  readonly docId: number;
  /** The start of the heading the portal's page gives the act, as verified live (case ignored, whitespace collapsed). */
  readonly title: string;
};

export const CODES: readonly Code[] = [
  { key: "cod-fiscal", name: "Codul fiscal", act: "Legea nr. 227/2015", docId: 171282, title: "CODUL FISCAL din 8 septembrie 2015", aliases: ["cod fiscal", "codul fiscal", "noul cod fiscal", "cf"] },
  { key: "norme-cod-fiscal", name: "Normele metodologice de aplicare a Codului fiscal", act: "HG nr. 1/2016", docId: 174823, title: "NORME METODOLOGICE din 6 ianuarie 2016", aliases: ["norme metodologice cod fiscal", "normele metodologice ale codului fiscal", "normele metodologice de aplicare a codului fiscal", "norme de aplicare cod fiscal", "norme cf", "hg 1 2016"] },
  { key: "cod-procedura-fiscala", name: "Codul de procedură fiscală", act: "Legea nr. 207/2015", docId: 170007, title: "CODUL DE PROCEDURĂ FISCALĂ din 20 iulie 2015", aliases: ["cod procedura fiscala", "codul de procedura fiscala", "cod de procedura fiscala", "cpf", "legea 207 2015"] },
  { key: "cod-civil", name: "Codul civil", act: "Legea nr. 287/2009", docId: 130143, title: "CODUL CIVIL din 17 iulie 2009", aliases: ["cod civil", "codul civil", "noul cod civil", "cc", "ncc"] },
  { key: "cod-procedura-civila", name: "Codul de procedură civilă", act: "Legea nr. 134/2010", docId: 167140, title: "CODUL DE PROCEDURĂ CIVILĂ din 1 iulie 2010", aliases: ["cod procedura civila", "codul de procedura civila", "cod de procedura civila", "noul cod de procedura civila", "cpc", "ncpc"] },
  { key: "cod-penal", name: "Codul penal", act: "Legea nr. 286/2009", docId: 109855, title: "CODUL PENAL din 17 iulie 2009", aliases: ["cod penal", "codul penal", "noul cod penal", "cp", "ncp"] },
  { key: "cod-procedura-penala", name: "Codul de procedură penală", act: "Legea nr. 135/2010", docId: 120611, title: "CODUL DE PROCEDURĂ PENALĂ din 1 iulie 2010", aliases: ["cod procedura penala", "codul de procedura penala", "cod de procedura penala", "noul cod de procedura penala", "cpp", "ncpp"] },
  { key: "cod-muncii", name: "Codul muncii", act: "Legea nr. 53/2003", docId: 128647, title: "CODUL MUNCII din 24 ianuarie 2003", aliases: ["codul muncii", "cod muncii", "legea 53 2003"] },
  { key: "cod-administrativ", name: "Codul administrativ", act: "OUG nr. 57/2019", docId: 215925, title: "ORDONANȚĂ DE URGENȚĂ nr. 57 din 3 iulie 2019", aliases: ["cod administrativ", "codul administrativ", "oug 57 2019"] },
  { key: "cod-vamal", name: "Codul vamal", act: "Legea nr. 86/2006", docId: 70955, title: "CODUL VAMAL din 10 aprilie 2006", aliases: ["cod vamal", "codul vamal", "codul vamal al romaniei", "legea 86 2006"] },
  { key: "cod-insolventei", name: "Codul insolvenței", act: "Legea nr. 85/2014", docId: 159286, title: "LEGE nr. 85 din 25 iunie 2014", aliases: ["codul insolventei", "cod insolventa", "legea insolventei", "legea 85 2014"] },
  { key: "constitutia", name: "Constituția României", act: "Constituția din 21 noiembrie 1991, republicată", docId: 1413, title: "CONSTITUȚIE din 21 noiembrie 1991", aliases: ["constitutia romaniei", "constitutia", "constitutie", "constitutia republicata"] },
];

/** Text folded for naming an act: lower case, diacritics removed (ş and ș alike), everything but letters and digits one space. */
export const foldName = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** The ids the portal hands out are positive integers well inside 32 bits. */
const MAX_DOC_ID = 2_147_483_647;

const docIdOf = (digits: string): number | undefined => {
  const id = Number(digits);
  return Number.isSafeInteger(id) && id >= 1 && id <= MAX_DOC_ID ? id : undefined;
};

/**
 * Where the Portal Legislativ lives and how it addresses a document: the one
 * place that knows it, for every layer (the page URL is the act's canonical,
 * stable identifier, so it belongs to the domain, not to the HTTP client).
 */
export const PORTAL_ORIGIN = "https://legislatie.just.ro";
export const PORTAL_HOME = `${PORTAL_ORIGIN}/`;
/** The path of a document's page, under any origin. */
export const pagePath = (docId: number): string => `/Public/DetaliiDocument/${docId}`;
/** The canonical page of a document id. */
export const pageUrl = (docId: number): string => `${PORTAL_ORIGIN}${pagePath(docId)}`;

const PORTAL_HOST = /^(?:www\.)?legislatie\.just\.ro$/i;
const PORTAL_PATH = /^\/Public\/DetaliiDocument(?:Afis)?\/(\d+)(?:\/.*)?$/i;

const ACCEPTED = (): string =>
  `a code's key or name (${CODES.map((c) => c.key).join(", ")}), a document id such as 171282, or a Portal Legislativ address (https://legislatie.just.ro/Public/DetaliiDocument/<id>)`;

const bad = (input: string, why: string): never => fail(inputError(`"${input}" ${why}; give ${ACCEPTED()}`));

/** What a link to the portal names: a document id, or what is wrong with it. Undefined for a text that is no link and no number. */
export const portalIdOf = (input: string): { readonly docId: number } | { readonly wrong: string } | undefined => {
  const text = input.trim();
  if (/^\d+$/.test(text)) {
    const docId = docIdOf(text);
    return docId === undefined ? { wrong: "is not a document id" } : { docId };
  }
  if (!/^https?:\/\//i.test(text) && !/^(?:www\.)?legislatie\.just\.ro\//i.test(text)) return undefined;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return { wrong: "is not an address" };
  }
  if (!PORTAL_HOST.test(url.hostname)) return { wrong: "is not an address on legislatie.just.ro" };
  const id = PORTAL_PATH.exec(url.pathname)?.[1];
  const docId = id === undefined ? undefined : docIdOf(id);
  return docId === undefined ? { wrong: "is not the address of a document (/Public/DetaliiDocument/<id> or /Public/DetaliiDocumentAfis/<id>)" } : { docId };
};

/** A code's key or alias, a document id ("171282") or a portal URL, as a document id; fails with an input error otherwise. */
export const resolveAct = (input: string): number => {
  if (input.trim() === "") return bad(input, "is empty");
  const portal = portalIdOf(input);
  if (portal !== undefined) return "docId" in portal ? portal.docId : bad(input.trim(), portal.wrong);
  const name = foldName(input);
  const code = CODES.find((c) => foldName(c.key) === name || foldName(c.name) === name || c.aliases.some((a) => foldName(a) === name));
  return code?.docId ?? bad(input, "names no code this server knows");
};
