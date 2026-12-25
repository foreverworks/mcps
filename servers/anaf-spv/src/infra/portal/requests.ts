import type { RequestForm, Submitted } from "../../app/ports.js";
import { drift, fail } from "../../domain/errors.js";
import type { RequestFields } from "../../domain/requests.js";
import { actionNamed, componentsIn, type Flowx, hasComponent, type NodeView, type Proc } from "./flowx.js";
import { at, field, keysOf, text } from "./net.js";
import { afterSend } from "./sent.js";

/**
 * The request form ("Solicitări informații", flow SOLICITARI_INFORMATII), a
 * wizard of three steps: the identity (with the types it may request), the
 * details of the request, and a summary whose button sends it. Opening it
 * sends nothing: an unfinished wizard is dropped by SPV.
 */

const FLOW = "SOLICITARI_INFORMATII";
const DETAILS = "solicitare.detaliiSolicitare";

const isIdentity = (v: NodeView): boolean => field(v.data, "solicitariDisponibile") !== undefined;
const isDetails = (v: NodeView): boolean => hasComponent(v, "SELECT", `${DETAILS}.tipDocument`);
const isSummary = (v: NodeView): boolean => hasComponent(v, "BUTTON", "@@Trimite_Cererea");

const valuesOf = (list: unknown): readonly string[] =>
  Array.isArray(list) ? list.map((x: unknown) => text(field(x, "value")) ?? text(x) ?? "").filter((v) => v.trim() !== "").map((v) => v.trim()) : [];

const tipsOf = (list: unknown): readonly string[] => (Array.isArray(list) ? list.map((x: unknown) => text(field(x, "tip"))?.trim() ?? "").filter((t) => t !== "") : []);

/** The identities and types of step 1's data. Pure. */
export const requestFormIn = (data: unknown): RequestForm => {
  const offered = field(data, "solicitariDisponibile");
  if (offered === undefined) return fail(drift(`SPV's request form has no list of types (its data carries ${keysOf(data)})`));
  return { identities: [...new Set([...valuesOf(field(data, "listaCnp")), ...valuesOf(field(data, "listaCif"))])], personTypes: tipsOf(field(offered, "pf")), companyTypes: tipsOf(field(offered, "pj")) };
};

const ID_KEYS = ["idSolicitare", "numarSolicitare", "nrSolicitare", "idCerere", "numarCerere"] as const;

/** The request's id on a node after the send: under `solicitare`, or at the top; a bare `id` only under `solicitare`. Pure. */
export const requestIdIn = (data: unknown): string | undefined => {
  const solicitare = field(data, "solicitare");
  const places = [solicitare, data, field(data, "confirmare")];
  for (const value of [...places.flatMap((place) => ID_KEYS.map((key) => field(place, key))), field(solicitare, "id")]) {
    const id = text(value)?.trim();
    if (id !== undefined && /^\d+$/.test(id)) return id;
  }
  return undefined;
};

/** The fields of the summary's data that do not show what is about to be sent. Pure. */
export const requestMismatches = (data: unknown, sent: { readonly cif: string; readonly type: string }): readonly string[] => {
  const shown = (path: string): string => text(at(data, path))?.trim() ?? "";
  const person = /^\d{13}$/.test(sent.cif);
  const expected: readonly (readonly [string, string])[] = [
    ["solicitare.contribuabil.cif", person ? "" : sent.cif],
    ...(person ? [["solicitare.contribuabil.cnp", sent.cif] as const] : []),
    [`${DETAILS}.tipDocument`, sent.type],
  ];
  return expected.filter(([path, value]) => shown(path) !== value).map(([path]) => path);
};

/** The values step 2 sends for these fields, at the form's own paths; months as the codes of its `luni` list. Pure. */
export const detailValues = (type: string, fields: RequestFields, monthCode: (month: number) => string): Readonly<Record<string, unknown>> => ({
  [`${DETAILS}.tipDocument`]: type,
  ...(fields.year === undefined ? {} : { [`${DETAILS}.anRaportare`]: String(fields.year) }),
  ...(fields.month === undefined ? {} : { [`${DETAILS}.lunaRaportare`]: monthCode(fields.month) }),
  ...(fields.monthFrom === undefined ? {} : { [`${DETAILS}.lunaInceput`]: monthCode(fields.monthFrom) }),
  ...(fields.monthTo === undefined ? {} : { [`${DETAILS}.lunaSfarsit`]: monthCode(fields.monthTo) }),
  ...(fields.registrationNumber === undefined ? {} : { [`${DETAILS}.nrInregistrare`]: fields.registrationNumber }),
  ...(fields.secondaryOffice === undefined ? {} : { [`${DETAILS}.cuiSediuSecundar`]: fields.secondaryOffice }),
});

/** SPV's words for a refused step 2, saying so when they ask for the supporting archive this server does not send. Pure. */
export const withArchiveNote = (said: string): string =>
  /arhiv/i.test(said.normalize("NFD").replace(/\p{Diacritic}/gu, "")) ? `${said} (this type needs a supporting archive, which this server does not send)` : said;

export const makeRequests = (flowx: Flowx) => {
  const begin = async (): Promise<{ readonly proc: Proc; readonly view: NodeView }> => {
    const flow = await flowx.open(FLOW);
    const renderer = [...componentsIn(flow.template)].find((c) => c.kind === "PROCESS_RENDERER");
    const rdi = text(at(renderer?.raw, "displayOptions.flowxProps.process.resDefId")) ?? fail(drift(`SPV's ${FLOW} flow names no process to render`));
    const proc = await flowx.startProcess(flow, rdi, {});
    const first = await flowx.arrive(proc, isIdentity, "the request form's first step");
    if (first.kind === "refused") return fail(drift(`SPV's request form refused to open: ${first.messages.join("; ")}`));
    return first;
  };

  const requestForm = async (): Promise<RequestForm> => requestFormIn((await begin()).view.data);

  const submitRequest = async ({ cif, type, fields }: { readonly cif: string; readonly type: string; readonly fields: RequestFields }): Promise<Submitted> => {
    const { proc, view } = await begin();
    const preset = at(view.data, "solicitare.contribuabil");
    const person = /^\d{13}$/.test(cif);
    const identity = person ? { cnp: cif, cif: "" } : { cnp: text(field(preset, "cnp")) ?? "", cif };
    let p = await flowx.execute(proc, actionNamed(view.actions, "SPV's request form, step 1", "saveData"), { "solicitare.contribuabil.cnp": identity.cnp, "solicitare.contribuabil.cif": identity.cif });
    const details = await flowx.arrive(p, isDetails, "the request's details");
    if (details.kind === "refused") return { kind: "refused", message: details.messages.join("; ") };
    const months = fields.month === undefined && fields.monthFrom === undefined && fields.monthTo === undefined ? [] : await flowx.enumeration("luni");
    const monthCode = (month: number): string => months.find((m) => Number.parseInt(m.code, 10) === month)?.code ?? fail(drift(`SPV's list of months has no ${month}`));
    p = await flowx.execute(details.proc, actionNamed(details.view.actions, "SPV's request form, step 2", "saveData", { actiune: "continua" }), detailValues(type, fields, monthCode));
    const summary = await flowx.arrive(p, isSummary, "the request's summary");
    if (summary.kind === "refused") return { kind: "refused", message: withArchiveNote(summary.messages.join("; ")) };
    const differs = requestMismatches(summary.view.data, { cif, type });
    if (differs.length > 0) return fail(drift(`SPV's summary of the request does not show what was asked in ${differs.join(", ")}; nothing was sent`));
    const send = actionNamed(summary.view.actions, "SPV's request form, step 3", "saveData", { actiune: "continua" });
    return afterSend("the request", async () => {
      const sent = await flowx.execute(summary.proc, send, {});
      const after = await flowx.confirm(sent, requestIdIn, "the request's confirmation");
      if (after.kind === "refused") return { kind: "refused", message: after.messages.join("; ") };
      if (after.kind === "missing") return fail(drift(`SPV's answer to the request carries no request id this server knows (its data carries ${keysOf(after.data)}; under solicitare ${keysOf(field(after.data, "solicitare"))})`));
      return { kind: "registered", requestId: after.value };
    });
  };

  return { requestForm, submitRequest };
};
