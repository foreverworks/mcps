import { asAppError, fail } from "../../domain/errors.js";

/**
 * Run what follows a send (`what`: the request, the message, the filing).
 * Once it is sent, SPV may have acted on it, so no failure from here on may
 * make a caller send it again: a session that ends now is reported, not
 * signed in again and retried, and every failure says it may have gone
 * through.
 */
export const afterSend = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (thrown) {
    const error = asAppError(thrown);
    if (error === undefined) throw thrown;
    const note = `${what} was sent, so SPV may have taken it: look before sending it again`;
    switch (error.kind) {
      case "session_expired":
        return fail({ kind: "api", status: 0, message: `${error.message}, after ${note}` });
      case "api":
        return fail({ ...error, message: error.message.includes("may have been acted on") ? error.message : `${error.message}; ${note}` });
      case "drift":
        return fail({ ...error, message: `${error.message}; ${note}` });
      default:
        throw thrown;
    }
  }
};
