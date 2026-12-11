import { makeErrorKit } from "@foreverworks/mcp-kit";

/** The ways this server fails, as plain tagged data (packages/mcp-kit, errors.ts). */
export type AppError =
  /** The arguments cannot be answered as asked; nothing was fetched. */
  | { readonly kind: "input"; readonly message: string }
  /** The portal has no such act, form or article. */
  | { readonly kind: "not_found"; readonly message: string }
  /** The portal failed or could not be reached (status 0 is no connection). */
  | { readonly kind: "api"; readonly status: number; readonly message: string }
  /** The portal answered with something this server cannot read: a changed page or SOAP format. */
  | { readonly kind: "drift"; readonly message: string };

export const inputError = (message: string): AppError => ({ kind: "input", message });
export const notFound = (message: string): AppError => ({ kind: "not_found", message });
export const drift = (message: string): AppError => ({ kind: "drift", message });

export const { fail, asAppError } = makeErrorKit<AppError>("legislatie");

/** What to do about it, in one sentence. */
export const remedyFor = (error: AppError): string => {
  switch (error.kind) {
    case "input":
      return "fix what the message names and call again";
    case "not_found":
      return "check the act (search_acts finds its document id) and the article numbers (act_outline lists them)";
    case "api":
      return "the Portal Legislativ did not answer; retry in a few minutes, and if it never answers, check that this host may reach legislatie.just.ro (the portal refuses some networks, mostly outside the EU)";
    case "drift":
      return "the Portal Legislativ's page or SOAP answer is not what this server expects: compare https://legislatie.just.ro/ with the server's README and fix the parser";
  }
};
