import { type HttpFailure, liveFetch, OUTCOME_UNKNOWN } from "@foreverworks/mcp-kit";

import { type AppError, fail, sessionExpired } from "../../domain/errors.js";

/**
 * What every call to SPV's hosts shares: a host that refuses or does not
 * answer is named with the cause ("api-spv.anaf.ro did not answer
 * (ECONNREFUSED)"), and the kit's failures become this server's.
 */

export const causeOf = (thrown: unknown): string => {
  const error = thrown as { readonly code?: unknown; readonly message?: unknown; readonly cause?: { readonly code?: unknown; readonly message?: unknown } } | undefined;
  const code = error?.cause?.code ?? error?.code;
  if (typeof code === "string") return code;
  const message = error?.cause?.message ?? error?.message;
  return typeof message === "string" ? message : String(thrown);
};

/**
 * `fetch` whose transport errors say which host did not answer and why. The
 * error keeps its cause, so a refusal by the egress guard is still told
 * apart (the kit's isEgressDenied reads it).
 */
export const answering =
  (doFetch: typeof fetch = liveFetch): typeof fetch =>
  async (input, init) => {
    try {
      return await doFetch(input, init);
    } catch (thrown) {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const name = (thrown as { readonly name?: unknown } | undefined)?.name;
      if (name === "AbortError" || name === "TimeoutError") throw thrown;
      throw new Error(`${url.host} did not answer (${causeOf(thrown)})`, { cause: (thrown as { readonly cause?: unknown } | undefined)?.cause ?? thrown });
    }
  };

/** The words of an error body: an OpenID error, FlowX's message, or the start of the text. */
export const saidIn = (body: unknown): string | undefined => {
  if (typeof body === "string") return body.replace(/\s+/g, " ").trim().slice(0, 300) || undefined;
  if (typeof body !== "object" || body === null) return undefined;
  const b = body as Readonly<Record<string, unknown>>;
  const words = [b["error_description"], b["message"], b["error"], b["title"], b["detail"]].find((x): x is string => typeof x === "string" && x.trim() !== "");
  return words?.slice(0, 300);
};

/**
 * A failure of a call to SPV: 401 (after the one refresh the kit tries) is a
 * session SPV no longer honours; anything else is `api`, its status and words.
 */
export const failureOf =
  (service: string) =>
  (failure: HttpFailure): never => {
    if (failure.kind === "transport") return fail({ kind: "api", status: 0, message: failure.message });
    if (failure.kind === "rejected" && failure.status === 401) return fail(sessionExpired(`${service} answered 401: the session ended`));
    const said = "body" in failure ? saidIn(failure.body) : undefined;
    const error: AppError = {
      kind: "api",
      status: failure.status,
      message: `${failure.message}${said === undefined ? "" : `: ${said}`}${failure.kind === OUTCOME_UNKNOWN ? " (it may have been acted on: look before sending again)" : ""}`,
    };
    return fail(error);
  };

/** A value of a JSON object, or undefined. */
export const field = (v: unknown, key: string): unknown => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Readonly<Record<string, unknown>>)[key] : undefined);

/** A dotted path into a JSON value (`solicitare.contribuabil.cnp`). */
export const at = (v: unknown, path: string): unknown => path.split(".").reduce<unknown>((x, k) => field(x, k), v);

export const text = (v: unknown): string | undefined => (typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined);

/** The keys of an object, for a drift message that names what came and never its values. */
export const keysOf = (v: unknown): string => (typeof v === "object" && v !== null ? Object.keys(v).join(", ") || "none" : typeof v);
