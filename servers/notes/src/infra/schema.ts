/**
 * The tables, as statements that can run any number of times. One process at
 * a time runs them (an advisory lock), and each process once.
 *
 * No extension is needed: search is Postgres full text with the `simple`
 * configuration, so it does not stem or drop words of any language.
 */
export const SCHEMA: readonly string[] = [
  "CREATE SEQUENCE IF NOT EXISTS notes_seq",
  `CREATE TABLE IF NOT EXISTS notes (
     layer       text        NOT NULL,
     path        text        NOT NULL,
     content     text        NOT NULL,
     sha256      text        NOT NULL,
     frontmatter jsonb,
     name        text,
     description text,
     type        text,
     body        text        NOT NULL,
     stem        text        NOT NULL,
     version     integer     NOT NULL,
     seq         bigint      NOT NULL,
     archived    boolean     NOT NULL DEFAULT false,
     created_at  timestamptz NOT NULL,
     updated_at  timestamptz NOT NULL,
     updated_by  text        NOT NULL,
     search      tsvector GENERATED ALWAYS AS (
       setweight(to_tsvector('simple', coalesce(name, '')), 'A') ||
       setweight(to_tsvector('simple', coalesce(description, '')), 'B') ||
       setweight(to_tsvector('simple', body), 'D')
     ) STORED,
     PRIMARY KEY (layer, path)
   )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS notes_seq_idx ON notes (seq)",
  "CREATE INDEX IF NOT EXISTS notes_layer_seq_idx ON notes (layer, seq)",
  "CREATE INDEX IF NOT EXISTS notes_name_idx ON notes (layer, name)",
  "CREATE INDEX IF NOT EXISTS notes_stem_idx ON notes (layer, stem)",
  "CREATE INDEX IF NOT EXISTS notes_search_idx ON notes USING gin (search)",
  `CREATE TABLE IF NOT EXISTS note_versions (
     layer      text        NOT NULL,
     path       text        NOT NULL,
     version    integer     NOT NULL,
     content    text        NOT NULL,
     sha256     text        NOT NULL,
     archived   boolean     NOT NULL,
     op         text        NOT NULL,
     updated_at timestamptz NOT NULL,
     updated_by text        NOT NULL,
     PRIMARY KEY (layer, path, version)
   )`,
  `CREATE TABLE IF NOT EXISTS links (
     layer     text    NOT NULL,
     from_path text    NOT NULL,
     position  integer NOT NULL,
     target    text    NOT NULL,
     to_layer  text,
     to_path   text,
     PRIMARY KEY (layer, from_path, target)
   )`,
  "CREATE INDEX IF NOT EXISTS links_target_idx ON links (layer, target)",
  // The list items of index notes (config `indexes`), kept in step with the note by every write of it.
  `CREATE TABLE IF NOT EXISTS index_entries (
     id         bigserial PRIMARY KEY,
     layer      text    NOT NULL,
     index_path text,
     section    text    NOT NULL,
     position   integer NOT NULL,
     title      text    NOT NULL,
     target     text    NOT NULL,
     href       text,
     hook       text,
     line       text
   )`,
  // An earlier version made the table without these columns and never wrote a row to it. Rows without an
  // index note cannot be kept up to date or read back, so a leftover one is dropped; then the columns are required.
  "ALTER TABLE index_entries ADD COLUMN IF NOT EXISTS index_path text",
  "ALTER TABLE index_entries ADD COLUMN IF NOT EXISTS href text",
  "ALTER TABLE index_entries ADD COLUMN IF NOT EXISTS line text",
  "DELETE FROM index_entries WHERE index_path IS NULL OR href IS NULL OR line IS NULL",
  "ALTER TABLE index_entries ALTER COLUMN index_path SET NOT NULL",
  "ALTER TABLE index_entries ALTER COLUMN href SET NOT NULL",
  "ALTER TABLE index_entries ALTER COLUMN line SET NOT NULL",
  "DROP INDEX IF EXISTS index_entries_layer_idx",
  "CREATE INDEX IF NOT EXISTS index_entries_path_idx ON index_entries (layer, index_path, position)",
  "CREATE INDEX IF NOT EXISTS index_entries_target_idx ON index_entries (layer, target)",
  `CREATE TABLE IF NOT EXISTS note_events (
     seq       bigserial   PRIMARY KEY,
     layer     text        NOT NULL,
     path      text        NOT NULL,
     from_path text,
     version   integer     NOT NULL,
     kind      text        NOT NULL,
     actor     text        NOT NULL,
     at        timestamptz NOT NULL
   )`,
  "CREATE INDEX IF NOT EXISTS note_events_layer_seq_idx ON note_events (layer, seq)",
  "CREATE INDEX IF NOT EXISTS note_events_at_idx ON note_events (at)",
  // The newest event retention removed from a layer, so a cursor below it is known to have lost events.
  `CREATE TABLE IF NOT EXISTS note_event_floor (
     layer text   PRIMARY KEY,
     seq   bigint NOT NULL
   )`,
];
