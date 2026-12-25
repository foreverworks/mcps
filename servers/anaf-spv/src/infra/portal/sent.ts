import { asAppError, fail } from "../../domain/errors.js";

/**
 * Run what follows a send (`what`: the request, the message, the filing).
 * Once it is sent, SPV may have acted on it, so no failure from here on may
 * make a caller send it again: whatever failed (a session that ended, a
 * stream cut short, an answer this server does not know), it is reported as
 * an `api` failure saying it may have gone through, never signed in again and
 * retried.
 */
export const afterSend = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (thrown) {
    const error = asAppError(thrown);
    const said = error?.message ?? (thrown as { readonly message?: unknown } | undefined)?.message;
    return fail({
      kind: "api",
      status: error?.kind === "api" ? error.status : 0,
      message: `${typeof said === "string" ? said : String(thrown)}; ${what} may have been sent, so SPV may have taken it: look before sending it again`,
      sent: true,
    });
  }
};
