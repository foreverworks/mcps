import { makeErrorKit } from "@foreverworks/mcp-kit";

/** The ways this server fails, as plain tagged data (packages/mcp-kit, errors.ts). */
export type AppError =
  /** The arguments cannot be answered as asked: a fiscal code that fails its control digit, a search with no filter. */
  | { readonly kind: "input"; readonly message: string }
  /** No company, person or year matches. */
  | { readonly kind: "not_found"; readonly message: string }
  /** The open data is still being downloaded and indexed (the first start takes a while); `progress` says how far it got. */
  | { readonly kind: "not_ready"; readonly message: string; readonly progress?: string }
  /** data.gov.ro or ANAF failed or could not be reached (status 0 is no connection). */
  | { readonly kind: "api"; readonly service: string; readonly status: number; readonly message: string }
  /** A source answered with something this server does not read (a changed catalogue or file layout). */
  | { readonly kind: "drift"; readonly message: string };

export const inputError = (message: string): AppError => ({ kind: "input", message });
export const notFound = (message: string): AppError => ({ kind: "not_found", message });
export const drift = (message: string): AppError => ({ kind: "drift", message });

export const { fail, asAppError } = makeErrorKit<AppError>("romania-companies");

/** What to do about it, in one sentence. */
export const remedyFor = (error: AppError): string => {
  switch (error.kind) {
    case "input":
      return "fix what the message names and call again";
    case "not_found":
      return "check the fiscal code (CUI) or registration number; search_companies finds a company by name, and a company registered after the last register snapshot is known only to ANAF";
    case "not_ready":
      return "the register and the financial statements are still being downloaded and indexed; health shows the progress, and lookups by CUI already answer from ANAF";
    case "api":
      return `${error.service} did not answer; retry in a few minutes`;
    case "drift":
      return "a source's catalogue or file layout is not what this server reads: compare it with the server's README and fix the adapter";
  }
};
