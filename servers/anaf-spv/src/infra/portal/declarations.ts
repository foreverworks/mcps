import type { UploadOutcome } from "../../app/ports.js";
import { drift, fail } from "../../domain/errors.js";
import { actionNamed, type Flowx, validationIn } from "./flowx.js";
import { field, keysOf, saidIn, text } from "./net.js";
import { afterSend } from "./sent.js";

/**
 * Filing a declaration ("Depunere declarații PF", flow
 * DEPUNERE_DECLARATII_PF), as its page does it: the PDF uploaded into the
 * flow, read by SPV (`getMetadata`: the declaration's XML inside it), then
 * filed (`nrDepunere`), which answers the index de depunere.
 */

const FLOW = "DEPUNERE_DECLARATII_PF";
const INIT = "[DEPUNERE_DECLARATII_PF] initConstante";
const UPLOAD = "uploadFile";
const METADATA = "getMetadata";
const FILE = "[PF_DD] nrDepunere";
const DROP = "[PF_DD] stergeFisier";

/** What SPV read in an uploaded PDF: the lengths `nrDepunere` takes, or why it would not file it. Pure. */
export const metadataIn = (answer: unknown): { readonly kind: "readable"; readonly zip: unknown; readonly xml: unknown } | { readonly kind: "unreadable" } => {
  const meta = field(answer, "metadate");
  const zip = field(meta, "hZipLength");
  const xml = field(meta, "hXmlLength");
  const disabled = field(field(answer, "fileConfig"), "disabled") === true;
  if (meta === undefined && field(answer, "fileConfig") === undefined) return fail(drift(`SPV's reading of the PDF is not the one this server knows (it carries ${keysOf(answer)})`));
  const positive = (n: unknown): boolean => Number(text(n) ?? 0) > 0;
  return disabled || !positive(zip) || !positive(xml) ? { kind: "unreadable" } : { kind: "readable", zip, xml };
};

/** The filing's answer: its index de depunere, or SPV's words for why not. Pure. */
export const filedIn = (answer: unknown): UploadOutcome | undefined => {
  const index = text(field(answer, "numarDepunere"))?.trim();
  if (index !== undefined && index !== "") return { kind: "accepted", index };
  const said = validationIn(answer);
  if (said.length > 0) return { kind: "refused", message: said.join("; ") };
  const error = saidIn(field(answer, "error") ?? field(answer, "eroare"));
  return error === undefined ? undefined : { kind: "refused", message: error };
};

export const makeDeclarations = (flowx: Flowx) => async ({ fileName, bytes, cif }: { readonly fileName: string; readonly bytes: Uint8Array; readonly cif: string | undefined }): Promise<UploadOutcome> => {
  const flow = await flowx.open(FLOW);
  const init = await flowx.workflow(flow, INIT, {});
  const account = text(field(init, "cui"))?.trim();
  if (account === undefined || account === "") return fail(drift(`SPV's filing page names no account (it carries ${keysOf(init)})`));
  if (cif !== undefined && cif !== account) return { kind: "refused", message: `the PDF declares ${cif}, but this SPV account files as ${account}; nothing was sent` };
  const limitMb = Number(text(field(init, "limitaFisierMb")) ?? Number.NaN);
  if (Number.isFinite(limitMb) && bytes.byteLength > limitMb * 1024 * 1024) return { kind: "refused", message: `the PDF is ${bytes.byteLength} bytes; SPV takes at most ${limitMb} MB; nothing was sent` };
  const temp = await flowx.tempUpload({ name: fileName, type: "application/pdf", bytes });
  const file = await flowx.flowUpload(flow, actionNamed(flow.actions, `SPV's ${FLOW} flow`, UPLOAD), temp);
  const error = saidIn(field(file, "error"));
  if (error !== undefined) return { kind: "refused", message: `SPV did not take the PDF: ${error}` };
  const filePath = text(field(file, "filePath")) ?? fail(drift(`SPV took the PDF without a path for it (it carries ${keysOf(file)})`));
  const meta = metadataIn(await flowx.workflow(flow, METADATA, { file }));
  if (meta.kind === "unreadable") {
    await flowx.workflow(flow, DROP, { file }).catch(() => undefined);
    return { kind: "refused", message: "SPV read no declaration in this PDF; nothing was filed" };
  }
  return afterSend("the declaration", async () => {
    const answer = await flowx.workflow(flow, FILE, { cui: account, filePath, hZipLength: meta.zip, hXmlLength: meta.xml }, true);
    return filedIn(answer) ?? fail(drift(`SPV's answer to the filing carries no index de depunere this server knows (it carries ${keysOf(answer)})`));
  });
};
