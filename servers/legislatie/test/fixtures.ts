/** Invented acts and fakes for the layers above the portal: no real text, no network. */
import { type AppError, fail, notFound } from "../src/domain/errors.js";
import type { Documents, Read } from "../src/app/documents.js";
import type { Deps, PortalPort, SearchQuery } from "../src/app/ports.js";
import type { ActSummary, Article, Division, LegalDocument, Version } from "../src/domain/types.js";

export const FETCHED = Date.UTC(2026, 11, 11, 9, 30, 0);

export const article = (ordinal: number, number: string, heading: string, text: string, path: readonly string[] = [], notes: readonly string[] = []): Article => ({
  number,
  label: `Articolul ${number}`,
  heading,
  text,
  notes,
  path,
  ordinal,
});

export const division = (kind: Division["kind"], label: string, name: string, depth: number, first?: string, last?: string): Division => ({
  kind,
  label,
  name,
  depth,
  firstArticle: first,
  lastArticle: last,
});

export const VERSIONS: readonly Version[] = [
  { docId: 101, consolidatedOn: "2025-03-01" },
  { docId: 102, consolidatedOn: "2024-06-01" },
  { docId: 103, consolidatedOn: "2023-01-01" },
];

const ARTICLES = (rate: string): readonly Article[] => [
  article(0, "1", "Scop", "(1) Prezentul cod stabileşte regulile exemplului.\n(2) Se aplică tuturor.", ["Titlul I", "Capitolul I"], ["Alineatul (2) a fost introdus prin Legea nr. 9/2024."]),
  article(1, "2", "Cota", `Cota este de ${rate}%.`, ["Titlul I", "Capitolul I"], ["Articolul 2 a fost modificat prin Legea nr. 8/2025."]),
  article(2, "3", "Termene", "Termenul este de 30 de zile.", ["Titlul I", "Capitolul II"]),
  article(3, "4", "Definiţii", "În sensul prezentului cod:\na) contribuabil: persoana care datorează impozit;\nb) venit: suma încasată.", ["Titlul II"]),
  article(4, "4^1", "", "Articol inserat.", ["Titlul II"]),
  article(5, "5", "Excepţii", "Nu se aplică în caz de forţă majoră.", ["Titlul II"]),
  article(6, "6", "", "Alt text.", ["Titlul II"]),
  article(7, "7", "Final", "Prezentul cod intră în vigoare la 1 ianuarie.", ["Titlul II"]),
];

const OUTLINE: readonly Division[] = [
  division("title", "Titlul I", "Dispoziţii generale", 0, "1", "3"),
  division("chapter", "Capitolul I", "Scop", 1, "1", "2"),
  division("chapter", "Capitolul II", "Termene", 1, "3", "3"),
  division("title", "Titlul II", "Reguli", 0, "4", "7"),
  division("annex", "Anexa nr. 1", "", 0),
];

export const act = (docId: number, consolidatedOn: string, rate: string): LegalDocument => ({
  docId,
  title: "Legea nr. 1/2099 privind Codul fiscal",
  form: { kind: "consolidated", consolidatedOn },
  versions: VERSIONS,
  preamble: "Parlamentul României adoptă prezenta lege.",
  outline: OUTLINE,
  articles: ARTICLES(rate),
  annexes: [{ label: "Anexa nr. 1", name: "Formular", text: "Formular de exemplu." }],
});

/** The base page (the latest consolidation) and three earlier consolidations. */
export const DOCS: Readonly<Record<number, LegalDocument>> = {
  100: act(100, "2025-03-01", "10"),
  101: act(101, "2025-03-01", "10"),
  102: act(102, "2024-06-01", "16"),
  103: act(103, "2023-01-01", "19"),
  // An act that was never consolidated.
  200: { ...act(200, "2020-01-01", "5"), title: "Ordonanţa nr. 5/2020", form: { kind: "basic" }, versions: [] },
};

export type FakeDocuments = Documents & { readonly reads: { readonly docId: number; readonly fresh: boolean }[] };

export const fakeDocuments = (docs: Readonly<Record<number, LegalDocument>> = DOCS): FakeDocuments => {
  const reads: { docId: number; fresh: boolean }[] = [];
  return {
    reads,
    read: async (docId, options): Promise<Read> => {
      reads.push({ docId, fresh: options?.fresh === true });
      const doc = docs[docId];
      return doc === undefined ? fail(notFound(`the portal has no document ${docId}`)) : { doc, fetchedAt: FETCHED };
    },
  };
};

export const SUMMARIES: readonly ActSummary[] = [
  { docId: 100, type: "LEGE", number: "1", title: "privind Codul fiscal", issuer: "PARLAMENTUL", publication: "Monitorul Oficial 10/2099", inForceFrom: "2099-01-01", url: "https://legislatie.just.ro/Public/DetaliiDocument/100" },
  { docId: 200, type: "ORDONANŢĂ", number: "5", title: "privind exemplele", issuer: "GUVERNUL", publication: "Monitorul Oficial 11/2020", inForceFrom: undefined, url: "https://legislatie.just.ro/Public/DetaliiDocument/200" },
];

export type FakePortal = PortalPort & { readonly searched: SearchQuery[]; failPing: (error: AppError) => void };

export const fakePortal = (results: (query: SearchQuery) => readonly ActSummary[] = () => SUMMARIES): FakePortal => {
  const searched: SearchQuery[] = [];
  let pingFails: AppError | undefined;
  return {
    searched,
    failPing: (error) => {
      pingFails = error;
    },
    search: async (query) => {
      searched.push(query);
      return results(query);
    },
    page: async () => fail(notFound("pages are read through the documents fake")),
    ping: async () => {
      if (pingFails !== undefined) fail(pingFails);
    },
  };
};

export const fakeDeps = (portal: PortalPort = fakePortal(), now: () => number = () => FETCHED): Deps => ({ portal, now, freshMs: 6 * 3_600_000, keep: 6 });
