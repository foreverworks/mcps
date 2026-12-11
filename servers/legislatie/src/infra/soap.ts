import { isIsoDate } from "@foreverworks/mcp-kit";

import type { SearchQuery } from "../app/ports.js";
import { pageUrl } from "../domain/acts.js";
import { drift, fail } from "../domain/errors.js";
import type { ActSummary } from "../domain/types.js";

/**
 * The Portal Legislativ's SOAP service (WCF, SOAP 1.1), read 2026-12-11:
 *
 * - `GetToken` takes nothing and answers `<GetTokenResult>` with a 58-character
 *   token. Every other call carries one in `<tokenKey>`.
 * - `Search` takes a `SearchModel` (data contract namespace
 *   `http://schemas.datacontract.org/2004/07/FreeWebService`; WCF wants the
 *   members in alphabetical order, which is the order below) and the token,
 *   and answers a `SearchResult` holding up to `RezultatePagina` (at most 10)
 *   `Legi` records, or an empty `SearchResult` for no match.
 * - NumarPagina is 1-based: 0 and 1 both answer the first ten acts (measured
 *   2026-12-11, number 905). The query's page is 0-based, so one is added here.
 *   SearchAn is a lower bound, not the year: year 2017 answers 2017 to 2020.
 * - Each `Legi` carries DataVigoare, Emitent, LinkHtml, Numar, Publicatie,
 *   Text, TipAct and Titlu. Text is the act's FULL text (up to 1.4 MB a
 *   record, 6 MB for a title search), which this server never uses: it is cut
 *   out before anything else is read, and kept nowhere.
 * - A fault (a rejected token, an internal error) comes as HTTP 500 with a SOAP
 *   `Fault` body, which `faultOf` reads.
 *
 * Emitent arrives with `?` where the portal's own encoding lost a character
 * outside Latin-1 (ș, ț: "Pre?edintele României"). The loss is in the bytes
 * the portal sends (0x3F), not in how this reads them. Titlu is not affected:
 * it ends in the issuer's name in capitals or mixed case with the letters
 * intact, so `issuerOf` puts them back from there when the two agree.
 *
 * Pure: no I/O.
 */

export const SOAP_NAMESPACE = "http://tempuri.org/";
const CONTRACT_NAMESPACE = "http://schemas.datacontract.org/2004/07/FreeWebService";

/** The SOAPAction header of a call: quoted, as WCF expects. */
export const soapAction = (operation: "GetToken" | "Search"): string => `"${SOAP_NAMESPACE}IFreeWebService/${operation}"`;

const envelope = (body: string): string =>
  `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>${body}</s:Body></s:Envelope>`;

export const tokenEnvelope = (): string => envelope(`<GetToken xmlns="${SOAP_NAMESPACE}"/>`);

const escapeXml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const member = (name: string, value: string | number | undefined): string =>
  value === undefined || value === "" ? `<a:${name} i:nil="true"/>` : `<a:${name}>${escapeXml(String(value))}</a:${name}>`;

/** The Search call for `query` with `token`. */
export const searchEnvelope = (query: SearchQuery, token: string): string =>
  envelope(
    `<Search xmlns="${SOAP_NAMESPACE}"><SearchModel xmlns:a="${CONTRACT_NAMESPACE}" xmlns:i="http://www.w3.org/2001/XMLSchema-instance">` +
      `<a:NumarPagina>${Math.max(0, Math.trunc(query.page)) + 1}</a:NumarPagina><a:RezultatePagina>10</a:RezultatePagina>` +
      `${member("SearchAn", query.year)}${member("SearchNumar", query.number)}${member("SearchText", query.text)}${member("SearchTitlu", query.title)}` +
      `</SearchModel><tokenKey>${escapeXml(token)}</tokenKey></Search>`,
  );

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** XML character and entity references, decoded. */
const decode = (text: string): string =>
  text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g, (whole, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name !== undefined) return ENTITIES[name] ?? whole;
    const code = hex !== undefined ? parseInt(hex, 16) : Number(dec);
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/** Whitespace (tabs, line breaks, no-break spaces) collapsed to single spaces, the byte order mark dropped. */
const collapse = (text: string): string => text.replace(/﻿/g, "").replace(/[\s ]+/g, " ").trim();

const TAG = (name: string): RegExp => new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s[^>/]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>`);

/** The text of the first `<name>` element in `xml`, decoded; undefined when absent, empty or nil. */
const field = (xml: string, name: string): string | undefined => {
  const raw = TAG(name).exec(xml)?.[1];
  return raw === undefined ? undefined : decode(raw);
};

/** The fault text of a SOAP Fault body, undefined for anything else. */
export const faultOf = (body: unknown): string | undefined => {
  if (typeof body !== "string" || !/<(?:\w+:)?Fault[\s>]/.test(body)) return undefined;
  const text = field(body, "faultstring");
  return text === undefined ? "a SOAP fault with no message" : collapse(text);
};

/** The portal's own wording when a token is no longer good: "TOKEN INVALID SAU EXPIRAT! REGENERATI TOKEN". */
export const isTokenFault = (body: unknown): boolean => typeof body === "string" && /TOKEN\s+INVALID/i.test(body.slice(0, 2000));

const failOnFault = (xml: string, what: string): void => {
  const fault = faultOf(xml);
  if (fault !== undefined) fail({ kind: "api", status: 500, message: `the Portal Legislativ's ${what} answered with a fault: ${fault}` });
};

/** The token a GetToken answer carries. */
export const parseToken = (xml: string): string => {
  failOnFault(xml, "GetToken");
  const token = field(xml, "GetTokenResult")?.trim();
  return token !== undefined && /^[A-Za-z0-9]{8,200}$/.test(token) ? token : fail(drift("the Portal Legislativ's GetToken answer holds no token (no GetTokenResult of letters and digits)"));
};

/** What follows the title in Titlu: the issuer and the publication, labelled "EMITENT:" and "PUBLICAT ÎN:" (colons absent in some records). */
const TITLE_END = /\s(?:EMITENT|PUBLICAT\s+[ÎI]N)\b/;

const titleOf = (titlu: string): string => {
  const flat = ` ${collapse(titlu)}`;
  const cut = TITLE_END.exec(flat);
  return (cut === null ? flat : flat.slice(0, cut.index)).trim();
};

/** The issuer as Titlu writes it: the words between EMITENT and PUBLICAT ÎN. */
const issuerInTitle = (titlu: string): string | undefined => {
  const flat = collapse(titlu);
  const from = /\bEMITENT\b\s*:?\s*/.exec(flat);
  if (from === null) return undefined;
  const rest = flat.slice(from.index + from[0].length);
  const end = /\bPUBLICAT\s+[ÎI]N\b/.exec(rest);
  const issuer = (end === null ? rest : rest.slice(0, end.index)).trim();
  return issuer === "" ? undefined : issuer;
};

/**
 * The issuer with the `?` the portal puts for ș and ț put back. Titlu names the
 * same issuer with its letters intact, in capitals ("CONSILIUL CONCURENŢEI") or
 * as written ("Înalta Curte de Casaţie şi Justiţie"), sometimes longer than the
 * Emitent: when the Emitent is the start of it, letter for letter, each `?` takes the letter that stands in its place,
 * lower case unless Titlu is mixed case. When it does not match, the Emitent is
 * kept as the portal sent it, `?` and all.
 */
export const issuerOf = (emitent: string, titlu: string): string => {
  const issuer = collapse(emitent);
  if (!issuer.includes("?")) return issuer;
  const named = issuerInTitle(titlu);
  // Titlu may name more than the Emitent does ("... JUSTIŢIE - COMPLETUL COMPETENT ..."): the Emitent is then its start.
  if (named === undefined || named.length < issuer.length || /^[\p{L}\p{N}]/u.test(named.slice(issuer.length))) return issuer;
  const capitals = named === named.toUpperCase();
  let rebuilt = "";
  for (let i = 0; i < issuer.length; i += 1) {
    const mine = issuer.charAt(i);
    const theirs = named.charAt(i);
    if (mine === "?") rebuilt += capitals ? theirs.toLowerCase() : theirs;
    else if (mine.toLowerCase() !== theirs.toLowerCase()) return issuer;
    else rebuilt += mine;
  }
  return rebuilt;
};

const dateOf = (text: string | undefined): string | undefined => {
  const day = text === undefined ? undefined : /^\d{4}-\d{2}-\d{2}/.exec(text.trim())?.[0];
  return day !== undefined && isIsoDate(day) ? day : undefined;
};

/** The year an act is dated, from the date its title carries ("LEGE nr. 227 din 8 septembrie 2015 ..."); undefined when the title has no such date. */
export const yearOf = (title: string): number | undefined => {
  const year = /\bdin\s+\d{1,2}\s+\p{L}+\s+(\d{4})\b/u.exec(title)?.[1];
  return year === undefined ? undefined : Number(year);
};

const RECORD = /<(?:[\w.-]+:)?Legi>([\s\S]*?)<\/(?:[\w.-]+:)?Legi>/g;
const TEXT = /<(?:[\w.-]+:)?Text(?:\s[^>/]*)?>[\s\S]*?<\/(?:[\w.-]+:)?Text>/g;

/** The acts a Search answer lists, without their text. */
export const parseSearch = (xml: string): readonly ActSummary[] => {
  failOnFault(xml, "Search");
  if (!/<(?:\w+:)?SearchResponse[\s>]/.test(xml)) fail(drift("the Portal Legislativ's Search answer is not a SearchResponse"));
  // The full text of every act, up to megabytes of it, is cut out before anything else is read.
  const lean = xml.replace(TEXT, "");
  return [...lean.matchAll(RECORD)].map((record): ActSummary => {
    const body = record[1] ?? "";
    const link = field(body, "LinkHtml") ?? "";
    const id = /DetaliiDocument(?:Afis)?\/(\d+)/.exec(link)?.[1];
    if (id === undefined) fail(drift(`the Portal Legislativ listed an act whose LinkHtml "${link}" holds no document id`));
    const docId = Number(id);
    const titlu = field(body, "Titlu") ?? "";
    const title = titleOf(titlu);
    return {
      docId,
      type: collapse(field(body, "TipAct") ?? ""),
      number: collapse(field(body, "Numar") ?? ""),
      title,
      issuer: issuerOf(field(body, "Emitent") ?? "", titlu),
      publication: collapse(field(body, "Publicatie") ?? ""),
      year: yearOf(title),
      inForceFrom: dateOf(field(body, "DataVigoare")),
      url: pageUrl(docId),
    };
  });
};
