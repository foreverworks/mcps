import { makeErrorKit } from "@foreverworks/mcp-kit";

import type { NoteView } from "./note.js";

/**
 * The ways this server fails, as plain tagged data (packages/mcp-kit, errors.ts).
 * The kind is the typed code a client branches on.
 */
export type AppError =
  /** A setting is missing or unusable; nothing was done. */
  | { readonly kind: "config"; readonly variable?: string; readonly message: string }
  /** The request cannot be answered as asked: a local check names what is wrong. */
  | { readonly kind: "input"; readonly message: string }
  /** The client has no right to do this in that layer (or the layer does not exist). */
  | { readonly kind: "forbidden"; readonly message: string }
  /** No such note. */
  | { readonly kind: "not_found"; readonly message: string }
  /** A create (base_version 0) found a live note at that path. */
  | { readonly kind: "exists"; readonly message: string; readonly current: NoteView }
  /** The note changed since the version the client read; `current` is what it is now. */
  | { readonly kind: "stale"; readonly message: string; readonly current: NoteView }
  /** A note's text is larger than the limit. */
  | { readonly kind: "too_large"; readonly message: string; readonly limit: number }
  /** A strict layer refuses a write that adds a link to nothing. */
  | { readonly kind: "unresolved_links"; readonly message: string; readonly unresolved_links: readonly string[] }
  /** A change cursor older than the oldest event kept: the client must read again in full. */
  | { readonly kind: "gone"; readonly message: string; readonly oldest_kept: number }
  /** The database refused or could not be reached. */
  | { readonly kind: "database"; readonly message: string; readonly code?: string };

export const configError = (message: string, variable?: string): AppError =>
  variable === undefined ? { kind: "config", message } : { kind: "config", variable, message };
export const inputError = (message: string): AppError => ({ kind: "input", message });
export const forbidden = (message: string): AppError => ({ kind: "forbidden", message });
export const notFound = (message: string): AppError => ({ kind: "not_found", message });

export const gone = (message: string, oldestKept: number): AppError => ({ kind: "gone", message, oldest_kept: oldestKept });

export const tooLarge = (message: string, limit: number): AppError => ({ kind: "too_large", message, limit });
export const unresolvedLinks = (message: string, unresolved: readonly string[]): AppError => ({ kind: "unresolved_links", message, unresolved_links: unresolved });
export const exists = (message: string, current: NoteView): AppError => ({ kind: "exists", message, current });
export const stale = (message: string, current: NoteView): AppError => ({ kind: "stale", message, current });

export const { fail, asAppError } = makeErrorKit<AppError>("notes");

/** What the operator should do about it, in one sentence. */
export const remedyFor = (error: AppError): string => {
  switch (error.kind) {
    case "config":
      return error.variable === undefined
        ? "fix the setting the message names, then call list"
        : `set ${error.variable} (the README's Configuration section says what it takes), then call again`;
    case "input":
      return "fix what the message names and call again";
    case "forbidden":
      return "use a layer this client may use, or ask the operator to grant it in the clients section of the notes config";
    case "not_found":
      return "list shows what exists; an archived note is read with get and include_archived on list";
    case "exists":
      return "read the note in `current`, then put it with base_version set to its version, or choose another path";
    case "stale":
      return "the note changed meanwhile: merge your change into `current`, then put again with base_version set to its version";
    case "too_large":
      return "split the note, or ask the operator to raise maxNoteBytes in the notes config";
    case "unresolved_links":
      return "create the notes the links name first, or fix the link text; a layer set to report instead of strict only warns";
    case "gone":
      return "the cursor is older than the events kept: read the layer again in full (export or list), then call changes with since set to now";
    case "database":
      return "check that the database answers; the message is Postgres's own and names what it refused";
  }
};
