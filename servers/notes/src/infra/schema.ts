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
  `CREATE TABLE IF NOT EXISTS index_entries (
     id       bigserial PRIMARY KEY,
     layer    text    NOT NULL,
     section  text    NOT NULL,
     position integer NOT NULL,
     title    text    NOT NULL,
     target   text    NOT NULL,
     hook     text
   )`,
  "CREATE INDEX IF NOT EXISTS index_entries_layer_idx ON index_entries (layer, section, position)",
];
