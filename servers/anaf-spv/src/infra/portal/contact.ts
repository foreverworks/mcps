import type { ContactOutcome, ContactSubmission } from "../../app/ports.js";
import { type Choice, type ContactForm, type ContactRegistered, sameText } from "../../domain/contact.js";
import { dateAt } from "../../domain/dates.js";
import { drift, fail } from "../../domain/errors.js";
import { actionNamed, type Flowx, hasComponent, type NodeView, type Proc } from "./flowx.js";
import { at, field, keysOf, text } from "./net.js";
import { afterSend } from "./sent.js";

/**
 * The contact form ("Formular de contact", flow SPV_FORMULAR_CONTACT), a
 * wizard of four steps: the identity, the category, the text with an
 * optional attachment, and a summary whose button sends it. Opening it sends
 * nothing.
 */

const FLOW = "SPV_FORMULAR_CONTACT";
const START = "Formular_Contact_SPV";
const CATEGORIES = "tipSolicitareFCLogat";
const QUESTION = "ASIST_PUBLIC.solicitare.intrebare";
/** The question field's own pattern, `^[\s\S]{1,1500}$`. */
const TEXT_MAX = 1500;

const isIdentity = (v: NodeView): boolean => field(v.data, "tipAutentificare") !== undefined;
const isCategory = (v: NodeView): boolean => hasComponent(v, "SELECT", "ASIST_PUBLIC.CODCATEG");
const isText = (v: NodeView): boolean => hasComponent(v, "TEXTAREA", QUESTION);
const isSummary = (v: NodeView): boolean => hasComponent(v, "BUTTON", "@@COMUNE_Trimite");

const choicesOf = (list: unknown): readonly Choice[] =>
  Array.isArray(list)
    ? list.flatMap((x: unknown): Choice[] => {
        const value = (text(field(x, "value")) ?? text(x))?.trim();
        return value === undefined || value === "" ? [] : [{ value, label: text(field(x, "label"))?.trim() ?? value }];
      })
    : [];

/** The identities step 1 offers, and the one it has chosen. Pure. */
export const identitiesIn = (data: unknown): { readonly identities: readonly Choice[]; readonly preselected: string | undefined } => {
  const listed = [...choicesOf(field(data, "listaCnp") ?? field(data, "listaCNPuri")), ...choicesOf(field(data, "listaCif") ?? field(data, "listaCIFuri"))];
  const cnp = text(field(data, "cnp"))?.trim();
  const cif = text(field(data, "cif"))?.trim();
  const identities = listed.length > 0 ? listed : cnp !== undefined && cnp !== "" ? [{ value: cnp, label: cnp }] : [];
  if (identities.length === 0) return fail(drift(`SPV's contact form offers no identity (its data carries ${keysOf(data)})`));
  return { identities, preselected: cif !== undefined && cif !== "" ? cif : cnp };
};

const NUMBER_KEYS = ["numarInregistrare", "nrInregistrare", "numarSolicitare", "nrSolicitare", "numarPetitie", "nrPetitie"] as const;
const DATE_KEYS = ["dataInregistrare", "dataSolicitare", "dataPetitie"] as const;

/** The first of these keys anywhere in the data (three levels deep). Pure. */
const findKey = (data: unknown, keys: readonly string[], depth = 3): string | undefined => {
  if (typeof data !== "object" || data === null || depth < 0) return undefined;
  for (const key of keys) {
    const v = text(field(data, key))?.trim();
    if (v !== undefined && v !== "") return v;
  }
  for (const v of Object.values(data)) {
    const found = findKey(v, keys, depth - 1);
    if (found !== undefined) return found;
  }
  return undefined;
};

/** dd.mm.yyyy of what a date field holds (dd.mm.yyyy, or an ISO date), or undefined. Pure. */
const shownDay = (value: string | undefined): string | undefined => {
  if (value === undefined) return undefined;
  const ro = /(\d{2})\.(\d{2})\.(\d{4})/.exec(value);
  if (ro !== null) return `${ro[1]}.${ro[2]}.${ro[3]}`;
  const iso = /(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return iso === null ? undefined : `${iso[3]}.${iso[2]}.${iso[1]}`;
};

/**
 * The form's own id once SPV has registered the message: on the new portal the
 * page after the send carries `idFormular` (an integer in the flow's data
 * model, the only identifier it has) beside `inrolare` and `linkuri`, and no
 * named registration number. Before the send it is empty. Pure.
 */
const formIdIn = (data: unknown): string | undefined => {
  const id = text(field(data, "idFormular"))?.trim();
  return id !== undefined && /^\d+$/.test(id) && Number(id) > 0 ? id : undefined;
};

/** The registration after the send, or undefined when the data carries no number. Pure. */
export const registrationIn = (data: unknown, summary: { readonly cif: string | undefined; readonly text: string | undefined }, sentOn: string): ContactRegistered | undefined => {
  const number = findKey(data, NUMBER_KEYS) ?? formIdIn(data);
  if (number === undefined) return undefined;
  return { registrationNumber: number, registeredOn: shownDay(findKey(data, DATE_KEYS)) ?? sentOn, shownCif: summary.cif, shownText: summary.text };
};

/**
 * The fields of the summary's data that do not show what is about to be sent.
 * The subcategory is read where the form sends it, else where the summary's
 * page reads its label from. Pure.
 */
export const contactMismatches = (data: unknown, sent: Pick<ContactSubmission, "cif" | "category" | "subcategory" | "text">): readonly string[] => {
  const shown = (path: string): string => text(at(data, path))?.trim() ?? "";
  const first = (v: unknown): unknown => (Array.isArray(v) ? v[0] : undefined);
  const translated = field(first(field(first(at(data, "translations.result.entries")), "children")), "code");
  const person = /^\d{13}$/.test(sent.cif);
  return [
    ...(shown("cif") !== (person ? "" : sent.cif) ? ["cif"] : []),
    ...(person && shown("cnp") !== sent.cif ? ["cnp"] : []),
    ...(shown("ASIST_PUBLIC.CODCATEG") !== sent.category ? ["ASIST_PUBLIC.CODCATEG"] : []),
    ...((shown("ASIST_PUBLIC.CODSUBCATEG") || (text(translated) ?? "")) !== (sent.subcategory ?? "") ? ["ASIST_PUBLIC.CODSUBCATEG"] : []),
    ...(!sameText(shown(QUESTION), sent.text) ? [QUESTION] : []),
  ];
};

const CONTENT_TYPES: Readonly<Record<string, string>> = { pdf: "application/pdf", tiff: "image/tiff", rtf: "application/rtf", zip: "application/zip", jpeg: "image/jpeg", jpg: "image/jpeg", gif: "image/gif", png: "image/png" };

const contentTypeOf = (name: string): string => CONTENT_TYPES[/\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ""] ?? "application/octet-stream";

export const makeContact = (flowx: Flowx, now: () => number) => {
  const begin = async (): Promise<{ readonly proc: Proc; readonly view: NodeView }> => {
    const flow = await flowx.open(FLOW);
    const start = actionNamed(flow.actions, `SPV's ${FLOW} flow`, START);
    const proc = await flowx.startProcess(flow, start.resDefId ?? fail(drift(`SPV's ${START} action starts no process`)), { linkSolicitareNoua: null, linkInapoi: null, acordGDPR: true });
    const first = await flowx.arrive(proc, isIdentity, "the contact form's first step");
    if (first.kind === "refused") return fail(drift(`SPV's contact form refused to open: ${first.messages.join("; ")}`));
    return first;
  };

  const contactForm = async (): Promise<ContactForm> => {
    const { view } = await begin();
    const { identities, preselected } = identitiesIn(view.data);
    const entries = await flowx.enumeration(CATEGORIES);
    const subcategoryGroups = await Promise.all(
      entries.filter((e) => e.child !== undefined).map(async (e) => ({ category: e.code, choices: (await flowx.enumeration(CATEGORIES, e.child)).map((c) => ({ value: c.code, label: c.label })) })),
    );
    return { identities, preselected, categories: entries.map((e) => ({ value: e.code, label: e.label })), subcategoryGroups, textMax: TEXT_MAX };
  };

  const submitContact = async (message: ContactSubmission): Promise<ContactOutcome> => {
    const { proc, view } = await begin();
    const { identities, preselected } = identitiesIn(view.data);
    if (!identities.some((i) => i.value === message.cif)) fail(drift(`SPV's contact form no longer offers ${message.cif}; nothing was sent`));
    const person = /^\d{13}$/.test(message.cif);
    const cnp = person ? message.cif : (text(field(view.data, "cnp"))?.trim() ?? "");
    let p = proc;
    if (message.cif !== preselected) p = await flowx.execute(p, actionNamed(view.actions, "SPV's contact form, step 1", "save"), { cif: person ? "" : message.cif, cnp });
    p = await flowx.execute(p, actionNamed(view.actions, "SPV's contact form, step 1", "saveData", { actiune: "inainte" }), { cnp });
    const category = await flowx.arrive(p, isCategory, "the contact form's category");
    if (category.kind === "refused") return { kind: "not_registered", message: category.messages.join("; ") };
    p = await flowx.execute(category.proc, actionNamed(category.view.actions, "SPV's contact form, step 2", "saveData", { actiune: "inainte" }), {
      "ASIST_PUBLIC.CODCATEG": message.category,
      ...(message.subcategory === undefined ? {} : { "ASIST_PUBLIC.CODSUBCATEG": message.subcategory }),
    });
    const question = await flowx.arrive(p, isText, "the contact form's text");
    if (question.kind === "refused") return { kind: "not_registered", message: question.messages.join("; ") };
    p = question.proc;
    let actions = question.view.actions;
    const file = message.attachment;
    if (file !== undefined) {
      const upload = question.view.actions.find((a) => a.type === "UPLOAD") ?? fail(drift("SPV's contact form has no upload action for the attachment; nothing was sent"));
      const temp = await flowx.tempUpload({ name: file.name, type: contentTypeOf(file.name), bytes: file.bytes });
      p = await flowx.execute(p, upload, {}, { exact: { [`${upload.actionName ?? upload.name}TempFileId`]: temp } });
      const taken = await flowx.awaitData(p, (data) => (text(at(data, "uploadedFile.originalFileName")) ?? "") !== "" || (text(at(data, "uploadedFile.error")) ?? "") !== "", "the attachment");
      const error = text(at(taken.data, "uploadedFile.error"));
      if (error !== undefined && error !== "") return { kind: "not_registered", message: `SPV did not take the attachment: ${error}` };
      actions = taken.actions.length > 0 ? taken.actions : actions;
    }
    p = await flowx.execute(p, actionNamed(actions, "SPV's contact form, step 3", "saveData", { actiune: "inainte" }), { [QUESTION]: message.text });
    const summary = await flowx.arrive(p, isSummary, "the contact form's summary");
    if (summary.kind === "refused") return { kind: "not_registered", message: summary.messages.join("; ") };
    const differs = contactMismatches(summary.view.data, message);
    if (differs.length > 0) return fail(drift(`SPV's summary of the message does not show what was asked in ${differs.join(", ")}; nothing was sent`));
    const shown = { cif: text(field(summary.view.data, "cif"))?.trim() || text(field(summary.view.data, "cnp"))?.trim(), text: text(at(summary.view.data, QUESTION)) };
    const send = actionNamed(summary.view.actions, "SPV's contact form, step 4", "saveData", { actiune: "inainte" });
    return afterSend("the message", async () => {
      const sent = await flowx.execute(summary.proc, send, {});
      const [y, m, d] = dateAt(now()).split("-");
      const after = await flowx.confirm(sent, (data) => registrationIn(data, shown, `${d}.${m}.${y}`), "the contact form's confirmation");
      if (after.kind === "refused") return { kind: "not_registered", message: after.messages.join("; ") };
      if (after.kind === "missing") return fail(drift(`SPV's answer to the message carries no registration number this server knows (its data carries ${keysOf(after.data)})`));
      return { kind: "registered", registered: after.value };
    });
  };

  return { contactForm, submitContact };
};
