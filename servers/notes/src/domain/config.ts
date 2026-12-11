export type Right = "none" | "read" | "write";
export type LinkMode = "report" | "strict";

/** The notes config file, after it has been checked. */
export type NotesConfig = {
  readonly layers: Readonly<Record<string, { readonly links: LinkMode }>>;
  readonly clients: Readonly<Record<string, Readonly<Record<string, Right>>>>;
  readonly maxNoteBytes: number;
};

export const DEFAULT_MAX_NOTE_BYTES = 2 * 1024 * 1024;
