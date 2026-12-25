import type { Downloaded, MessagesView } from "../../app/ports.js";
import { portalInstant } from "../../domain/dates.js";
import { drift, fail } from "../../domain/errors.js";
import type { MessageRow } from "../../domain/messages.js";
import type { Flow, Flowx } from "./flowx.js";
import { field, keysOf, text } from "./net.js";

/**
 * The message list ("Mesagerie", flow MESAGERIE): ten rows a page, read
 * page by page with its `toateMesajele` workflow, and a document with
 * `descarcaMesaj_workflow`, which answers the page the list is on with the
 * asked row carrying its file.
 */

const FLOW = "MESAGERIE";
const LIST = "toateMesajele";
const DOWNLOAD = "descarcaMesaj_workflow";
const MAX_PAGES = 1_000;

/** A row as the list answers it, with what a download asks for. */
export type ListedRow = MessageRow & { readonly page: number; readonly asked: { readonly idSolicitare: unknown; readonly id: unknown; readonly cif: unknown } };

/** One page of the list. Pure. */
export const pageIn = (answer: unknown): { readonly page: number; readonly last: boolean; readonly rows: readonly unknown[] } => {
  const rows = field(answer, "listaMesaje");
  const page = Number(text(field(answer, "pageNumber")) ?? Number.NaN);
  if (!Array.isArray(rows) || !Number.isInteger(page)) return fail(drift(`SPV's message list is not the one this server knows (it carries ${keysOf(answer)})`));
  return { page, last: field(answer, "isLastPage") === true, rows };
};

/** A row of the list as a MessageRow, or a drift naming the keys it carries. Pure. */
export const rowIn = (row: unknown, page: number): ListedRow => {
  const id = text(field(row, "id"));
  const type = text(field(row, "tipDocument"));
  const posted = text(field(row, "dataPrimirii"));
  const postedAtMs = posted === undefined ? undefined : portalInstant(posted);
  if (id === undefined || type === undefined || postedAtMs === undefined) return fail(drift(`a row of SPV's message list lacks its id, type or date (it carries ${keysOf(row)})`));
  const request = text(field(row, "idSolicitare"))?.trim();
  const archived = text(field(row, "termenSPV"));
  return {
    id,
    cif: text(field(row, "cif"))?.trim() ?? "",
    type: type.trim(),
    requestId: request === undefined || request === "" || request === "0" ? undefined : request,
    postedAtMs,
    archivedAtMs: archived === undefined ? undefined : portalInstant(archived),
    details: (text(field(row, "detalii")) ?? "").replace(/\s+/g, " ").trim(),
    page,
    asked: { idSolicitare: field(row, "idSolicitare") ?? null, id: field(row, "id"), cif: field(row, "cif") ?? null },
  };
};

/** The name a server gave a download (`attachment; filename="SV00000000001.pdf"`). Pure. */
export const servedFileName = (headers: Headers): string | undefined => {
  const disposition = headers.get("content-disposition") ?? "";
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(disposition)?.[1];
  if (star !== undefined) return decodeURIComponent(star.trim().replace(/^"|"$/g, ""));
  return /filename\s*=\s*"?([^";]+)"?/i.exec(disposition)?.[1]?.trim();
};

/** A `data:` URL's bytes and type. Pure. */
export const dataUrl = (url: string): { readonly bytes: Uint8Array; readonly contentType: string } | undefined => {
  const m = /^data:([^;,]*)((?:;[^;,]*)*?)(;base64)?,(.*)$/s.exec(url);
  if (m === null) return undefined;
  const payload = m[4] ?? "";
  const bytes = m[3] === undefined ? new TextEncoder().encode(decodeURIComponent(payload)) : new Uint8Array(Buffer.from(payload, "base64"));
  return { bytes, contentType: m[1] === "" ? "text/plain" : (m[1] ?? "application/octet-stream") };
};

export const makeMessages = (flowx: Flowx) => {
  /** Move the list to `page` (from its first), answering that page. */
  const toPage = async (flow: Flow, page: number) => {
    let current = pageIn(await flowx.workflow(flow, LIST, { actionType: "load", pageNumber: "1", filtersData: null }));
    while (current.page < page && !current.last) {
      const next = pageIn(await flowx.workflow(flow, LIST, { actionType: "inainte", pageNumber: String(current.page), filtersData: null }));
      if (next.page <= current.page) fail(drift(`SPV's message list did not move past page ${current.page}`));
      current = next;
    }
    return current;
  };

  return <T>(use: (view: MessagesView) => Promise<T>): Promise<T> =>
    (async () => {
      const flow = await flowx.open(FLOW);
      const rows: ListedRow[] = [];
      let current = pageIn(await flowx.workflow(flow, LIST, { actionType: "load", pageNumber: "1", filtersData: null }));
      rows.push(...current.rows.map((r) => rowIn(r, current.page)));
      for (let pages = 1; !current.last; pages += 1) {
        if (pages >= MAX_PAGES) fail(drift(`SPV's message list goes past ${MAX_PAGES} pages`));
        const next = pageIn(await flowx.workflow(flow, LIST, { actionType: "inainte", pageNumber: String(current.page), filtersData: null }));
        if (next.page <= current.page) fail(drift(`SPV's message list did not move past page ${current.page}`));
        current = next;
        rows.push(...current.rows.map((r) => rowIn(r, current.page)));
      }
      let onPage = current.page;
      let open = true;

      const fileOf = async (row: ListedRow): Promise<unknown> => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (attempt > 0 || onPage !== row.page) onPage = (await toPage(flow, row.page)).page;
          const answer = await flowx.workflow(flow, DOWNLOAD, { downloadMessage: row.asked });
          const listed = field(answer, "listaMesaje");
          const served = Array.isArray(listed) ? listed.find((r: unknown) => text(field(r, "id")) === row.id) : undefined;
          if (served !== undefined && text(field(served, "downloadBaseURL")) !== undefined) return served;
        }
        return fail(drift(`SPV answered the download of message ${row.id} without its file`));
      };

      const download = async (index: number): Promise<Downloaded> => {
        if (!open) fail(drift("a download from a listing whose operation has ended; list again"));
        const row = rows[index] ?? fail(drift(`no row ${index} in this listing`));
        const served = await fileOf(row);
        const url = text(field(served, "downloadBaseURL")) ?? "";
        const named = text(field(served, "numeFisier"))?.trim();
        const inline = dataUrl(url);
        if (inline !== undefined) {
          return { bytes: inline.bytes, fileName: named ?? fail(drift(`SPV served message ${row.id} without a file name, so it cannot be checked against its message`)), contentType: inline.contentType };
        }
        const document = await flowx.document(url);
        const fileName = servedFileName(document.headers) ?? named ?? fail(drift(`SPV served message ${row.id} without a file name, so it cannot be checked against its message`));
        return { bytes: document.bytes, fileName, contentType: document.headers.get("content-type") ?? "application/octet-stream" };
      };

      try {
        return await use({ rows: rows.map(({ page: _page, asked: _asked, ...row }) => row), download });
      } finally {
        open = false;
      }
    })();
};

/** The cheapest call that proves the session: the list's first page. */
export const probeWith = (flowx: Flowx) => async (): Promise<void> => {
  const flow = await flowx.open(FLOW);
  pageIn(await flowx.workflow(flow, LIST, { actionType: "load", pageNumber: "1", filtersData: null }));
};
