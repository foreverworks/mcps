import { makeErrorKit } from "@foreverworks/mcp-kit";

/** The ways this server fails, as plain tagged data (packages/mcp-kit, errors.ts). */
export type AppError =
  /** The arguments cannot be answered as asked: a bad date, a station name that matches nothing or too much. */
  | { readonly kind: "input"; readonly message: string }
  /** No such train, or no timetable loaded for the date asked. */
  | { readonly kind: "not_found"; readonly message: string }
  /** data.gov.ro failed or could not be reached (status 0 is no connection). */
  | { readonly kind: "api"; readonly status: number; readonly message: string }
  /** data.gov.ro answered with something that is not what this server reads (a changed catalogue, a timetable that is not Infofer's XML). */
  | { readonly kind: "drift"; readonly message: string };

export const inputError = (message: string): AppError => ({ kind: "input", message });
export const notFound = (message: string): AppError => ({ kind: "not_found", message });
export const drift = (message: string): AppError => ({ kind: "drift", message });

export const { fail, asAppError } = makeErrorKit<AppError>("romania-trains");

/** What to do about it, in one sentence. */
export const remedyFor = (error: AppError): string => {
  switch (error.kind) {
    case "input":
      return "fix what the message names and call again; find_station gives a station's exact name and code";
    case "not_found":
      return "check the train number or the date: the timetables cover the current timetable year (mid December to mid December) and the next one once published";
    case "api":
      return "data.gov.ro did not answer; retry in a few minutes";
    case "drift":
      return "data.gov.ro's catalogue or Infofer's XML is not what this server expects: compare https://data.gov.ro/organization/sc-informatica-feroviara-sa with the server's README and fix the adapter";
  }
};
