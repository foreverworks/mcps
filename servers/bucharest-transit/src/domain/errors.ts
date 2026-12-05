import { makeErrorKit } from "@foreverworks/mcp-kit";

/** The ways this server fails, as plain tagged data (packages/mcp-kit, errors.ts). */
export type AppError =
  /** The arguments cannot be answered as asked: a bad time, a place that matches nothing or several far-apart places. */
  | { readonly kind: "input"; readonly message: string }
  /** No such line or stop, no trip between the places in the window asked, or a date outside the timetable. */
  | { readonly kind: "not_found"; readonly message: string }
  /** The feed or the alerts could not be downloaded (status 0 is no connection). */
  | { readonly kind: "api"; readonly status: number; readonly message: string }
  /** The feed is not the GTFS this server reads: a missing file or column, an archive that does not open. */
  | { readonly kind: "drift"; readonly message: string };

export const inputError = (message: string): AppError => ({ kind: "input", message });
export const notFound = (message: string): AppError => ({ kind: "not_found", message });
export const apiError = (status: number, message: string): AppError => ({ kind: "api", status, message });
export const drift = (message: string): AppError => ({ kind: "drift", message });

export const { fail, asAppError } = makeErrorKit<AppError>("bucharest-transit");

/** What to do about it, in one sentence. */
export const remedyFor = (error: AppError): string => {
  switch (error.kind) {
    case "input":
      return "fix what the message names and call again; find_station gives a place's exact name and id";
    case "not_found":
      return "check the line, the place or the time: the timetable covers the dates health reports, and the metro does not run at night";
    case "api":
      return "the transport authority's server did not answer; retry in a few minutes (the timetable already on disk keeps answering)";
    case "drift":
      return "the published GTFS feed is not what this server reads: compare it with the server's README and fix the reader";
  }
};
