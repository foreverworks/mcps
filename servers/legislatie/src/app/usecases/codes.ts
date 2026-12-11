import { CODES } from "../../domain/acts.js";
import { actUrl } from "./common.js";

/** The codes this server knows by name. Reads nothing from the portal. */
export const codes = () => ({
  ok: true as const,
  count: CODES.length,
  codes: CODES.map((code) => ({ key: code.key, name: code.name, act: code.act, doc_id: code.docId, url: actUrl(code.docId), aliases: [...code.aliases] })),
  note: "Pass a key or an alias as `act` to the other tools. Any other act is reached by its document id or portal URL, which search_acts finds.",
});
