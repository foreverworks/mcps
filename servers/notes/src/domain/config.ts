export type Right = "none" | "read" | "write";
export type LinkMode = "report" | "strict";

/** What one layer is set to. */
export type LayerConfig = {
  readonly links: LinkMode;
  /** Path patterns (domain/glob.ts) of the notes that are index notes: their list items are kept as queryable entries. */
  readonly indexes: readonly string[];
};

/** The notes config file, after it has been checked. */
export type NotesConfig = {
  readonly layers: Readonly<Record<string, LayerConfig>>;
  readonly clients: Readonly<Record<string, Readonly<Record<string, Right>>>>;
  readonly maxNoteBytes: number;
  /** How many days the change feed keeps an event: a cursor older than that is `gone`. */
  readonly eventRetentionDays: number;
};

export const DEFAULT_MAX_NOTE_BYTES = 2 * 1024 * 1024;

export const DEFAULT_EVENT_RETENTION_DAYS = 30;
