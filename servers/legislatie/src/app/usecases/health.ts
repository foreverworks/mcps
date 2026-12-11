import { CODES } from "../../domain/acts.js";
import { asAppError, fail } from "../../domain/errors.js";
import type { Deps } from "../ports.js";
import { PORTAL_HOME } from "./common.js";

/** Whether the portal's SOAP service answers, and how long it took. */
export const health = async (deps: Deps) => {
  const started = deps.now();
  try {
    await deps.portal.ping();
  } catch (thrown) {
    const error = asAppError(thrown);
    const took = deps.now() - started;
    if (error?.kind === "api") return fail({ kind: "api", status: error.status, message: `the Portal Legislativ's search service did not answer (${error.message}) after ${took} ms` });
    throw thrown;
  }
  return { ok: true as const, source: PORTAL_HOME, search_service: "answering" as const, took_ms: deps.now() - started, codes: CODES.length };
};
