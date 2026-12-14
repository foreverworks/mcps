# <img src="icons/icon.svg" width="36" height="36" alt="Notes icon"> Notes MCP server

Give several AI assistants one shared set of markdown notes that they can
search, read, write and sync with a folder. Every note is a markdown file kept
byte for byte in Postgres, with a version number, a history, `[[links]]` to
other notes, full-text search, and rights per client and per layer, so one
assistant can write a layer that another may only read. Export and import
mirror a layer with a folder of `.md` files and back, and importing what you
just exported changes nothing. It writes only its own database; nothing here
touches money or sends anything out.

**You need** a Postgres database the server may create tables in (any recent
version, no extensions), and a small JSON file that names the layers and what
each client may do ([below](#the-config-file)).

## What you can ask

- "Search the shared notes for everything about the boiler service."
- "Read notes/heating.md, add the date of the last visit, and save it." (The
  assistant passes the version it read, so a note someone else changed meanwhile
  is never overwritten.)
- "Which notes link to the Maintenance Plan note, and which links point nowhere?"
- "Which lines of the table of contents point at notes/heating.md, and which notes does no table of contents list?"
- "What did notes/heating.md say three versions ago?"
- "Move notes/heating.md to home/heating.md and keep its history."
- "Export the shared layer so I can copy it into my folder of notes."
- "Import this folder into the team layer and archive what is no longer in it."

## Install

<!-- install:begin -->
> [!NOTE]
> Notes is one of this repository's [extras](../../README.md#extras), which run from a clone and are not published to npm, the MCP Registry or as desktop bundles. Run it on Node 22.19 or newer.

With Claude Code:

```bash
git clone https://github.com/foreverworks/mcps.git && cd mcps
npm ci && npm run build
claude mcp add notes -e NOTES_DATABASE_URL="<Database URL>" -e NOTES_CONFIG="<path to Notes config>" -- node "$PWD/servers/notes/dist/index.js"
```

Claude Desktop (Settings, Developer, Edit Config) and most other clients read the same command as JSON, with the full path of `servers/notes/dist/index.js` in your clone:

```json
{
  "mcpServers": {
    "notes": {
      "command": "node",
      "args": ["<path to the clone>/servers/notes/dist/index.js"],
      "env": {
        "NOTES_DATABASE_URL": "<Database URL>",
        "NOTES_CONFIG": "<path to Notes config>"
      }
    }
  }
}
```

The commands above set only what is required; [Configuration](#configuration) has the rest. To share one running copy between several clients over HTTP, see [docs/deploying.md](../../docs/deploying.md).
<!-- install:end -->

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `NOTES_DATABASE_URL` | yes | `postgresql://user@host:port/database` of the database that holds the notes. The password may be left out and given by the next variable. |
| `NOTES_DATABASE_PASSWORD_FILE` | no | File holding the database password. For a local run, `NOTES_DATABASE_PASSWORD` may hold it instead. |
| `NOTES_CONFIG` | yes | Path of the JSON config file described below. |

The server starts and lists its tools with none of these set; a tool that needs
one answers with a `config` error that names it. The tables are created on the
first call that needs them, by one process at a time, and only if they do not
exist; a table made by an earlier version is brought up to date in place. Where `MCP_EGRESS_ALLOW` is set, the database host must be listed in it
([docs/configuration.md](../../docs/configuration.md)).

### The config file

```json
{
  "layers": { "shared": { "links": "report", "indexes": ["README.md", "topics/*.md"] }, "box-a": {} },
  "clients": {
    "box-a": { "shared": "write", "box-a": "write" },
    "indexer": { "shared": "read" }
  },
  "maxNoteBytes": 2097152
}
```

- **`layers`** lists the layers that exist. A layer is a separate namespace of
  paths: the same path in two layers is two notes. A layer named in a call but
  not listed here does not exist. `links` is `report` (the default: dangling
  links are returned as warnings) or `strict` (a write that adds a link to
  nothing is refused). `indexes` lists the path patterns of the layer's
  [index notes](#how-it-works); it is empty by default. `*` matches inside one
  folder, `?` one character, and `**` as a whole folder level any number of
  folders (`topics/**` is everything under `topics/`). A pattern with a leading
  `/`, an empty or `..` segment or one of `[ ] { }` is a `config` error.
- **`clients`** says what each client may do in each layer: `none`, `read` or
  `write` (write includes read). A client that is not listed, or a layer a
  client does not name, has no right. The client is the name of the bearer token
  it called with (`token-<client>` in `MCP_HTTP_TOKENS_DIR`, see
  [docs/configuration.md](../../docs/configuration.md)); over stdio it is
  `stdio`, and it takes its rights from the same file. A layer that `clients`
  names but `layers` does not define stops the server's first call with a
  `config` error.
- **`maxNoteBytes`** is the largest note, in bytes of UTF-8 text. Default 2 MiB.
- **`eventRetentionDays`** is how long the change feed keeps its events
  ([below](#hearing-about-changes)). Default 30.

The file is read on the first call that needs it, and a restart picks up a
change.

## First run

1. Write the config file with one layer and one client, and set the three
   variables above. A local stdio run is the client `stdio`.
2. Ask the assistant to list notes. An empty list and no error means the
   database answered and the file was read.
3. Ask it to write a note, then to read it back, and to write it again from the
   version it read. A second write from the old version is refused as `stale`,
   which is the check that two assistants cannot overwrite each other.

## Tools

**read** changes nothing; **write** changes this server's own database. A
client without the right to a layer gets a `forbidden` error from every tool
that names it. Every failure is a typed code (`forbidden`, `not_found`,
`exists`, `stale`, `too_large`, `unresolved_links`, `input`, `config`,
`database`) with a remedy.

| Tool | Access | What it does |
|---|---|---|
| `get` | read | One note: its exact text, version, sha256, archived flag, the frontmatter, name, description and type worked out from it, and its links with where each points. |
| `list` | read | Notes without their text, in order of change, narrowed by layer, type, path prefix or a cursor, with a page cursor. |
| `search` | read | Full-text search over names, descriptions and bodies in the layers the client may read, with a snippet for each hit. |
| `history` | read | A note's versions, newest first, in pages of about 4 MiB, each with its text, what made it and who. |
| `export` | read | A layer's notes with their full text and sha256, in order of change and in pages, archived ones included so a folder mirror can delete them. |
| `index` | read | The lines of the layer's index notes as a table: section, position, title, target and hook of each list item that links to a note, or with `target` every line that points at one note. |
| `put` | write | Creates a note (`base_version` 0) or replaces it from the version you read; refuses a write that is not based on the current version, returning the current note. |
| `rename` | write | Moves a note to a new path, keeping its text; the old path becomes an archived note. |
| `archive` | write | Takes a note out of search and listings, keeping every version; `put` brings it back. |
| `changes` | read | What changed since a cursor, without waiting: one event per created, updated, renamed or archived note, with its version and who made it, never its text. Narrowed to a layer, a folder or one note. |
| `import` | write | Makes a layer hold the given files, with no base version: unchanged files change nothing, `deleted` and `complete_prefix` archive what is gone. Running it twice changes nothing the second time. |

## How it works

**A note is a file.** The text is stored exactly as sent: frontmatter, line
endings (CRLF too), trailing spaces and a missing final newline included. The
sha256 is of its UTF-8 bytes, so a folder that is exported and imported again is
unchanged by construction. Text with a NUL character or an unpaired surrogate is
refused, because a text column cannot keep it.

**What is worked out from the text.** If the first line is `---`, the YAML up to
the next `---` line is the frontmatter, stored as JSON. `name`, `description`
and `type` come from it (`type` also from `metadata.type`; any string). Frontmatter
that is missing, not a mapping or not valid YAML is simply absent: the note is
stored all the same. Clients never send these fields.

**Versions.** A note starts at version 1 and gains one with every change that
alters it. `put`, `rename` and `archive` take the `base_version` the client read;
if the note has moved on, the call is refused as `stale` and the error carries the
current note, so the client can merge and try again. Two writers starting from
the same version cannot both win: writes run one at a time inside the database.
That also gives every change a number (`seq`) in the order changes become visible,
so a cursor never skips a change that was committed late.

**Links.** Each `[[target]]` or `[[target|shown text]]` in the body is a link to
a note of the same layer: first the note whose `name` is the target, then the one
whose file name without `.md` is. A link to nothing is kept, marked unresolved,
and settles by itself when the note it names appears, is renamed or is archived.
In a `strict` layer a write that adds a new dangling link is refused; links a
note already had do not block editing it.

**Index notes.** A note that lists other notes (a table of contents, a hub page,
a `README.md` of links) is an index note when its path matches a pattern of its
layer's `indexes`. The text stays what people and assistants edit; the server
derives a table from it and keeps it in step: every `put`, `import`, `rename` and
`archive` of an index note parses it in the same transaction, so the table is
never older than the note. `index` reads the table: the lines of one index note,
of one section, or, with `target`, every line in any index note that points at a
note (no line means no index lists it; two mean it is listed twice). The rules
for what a line is:

- A line is a markdown list item (`-`, `*`, `+` or `1.`, at any depth) whose first
  link to a note is `[title](target)`. `target` is resolved against the index
  note's folder (`../x.md`, `./x.md`, a leading `/` for the layer's root) and
  returned as a path in the layer; a `#fragment` or `?query` is dropped and
  `%20` and the like are decoded. `href` is the destination as written.
- Only links to a `.md` file inside the layer count. URLs, `mailto:` links, `#anchors`,
  other file types, images, `[[wiki links]]`, links with no text and links that climb out
  of the layer give no entry; an item whose first such link is skipped uses the next one.
- `section` is the text of the nearest `##` heading above the line (empty before the
  first). `#` and `###` or deeper headings do not change it. Setext headings (underlined
  with `---`) are not read.
- `hook` is the rest of the line after the link, without leading spaces, `:`, `-`, en
  dashes and em dashes, or null when nothing is left. It is plain text as written, markup included.
- Fenced code blocks, indented code blocks (four columns or more, after a blank line and
  outside a list; inside a list the same indentation is a nested item), code spans, HTML
  comments and frontmatter are not read. A code span in the link text stays in the title
  as written. Only the line of the item is read, not lines that continue it.
- `position` counts the entries of the index note from 1, and `line` is the whole line as
  written, so a table of contents can be rebuilt and compared with the note.
- Archiving an index note removes its entries; renaming it moves them, read again against
  the new folder. Renaming a note that an index points at does not rewrite the index: the
  line keeps its old target until someone edits the index note, which is how a dead
  line is found.
- After `indexes` changes in the config, the server parses the index notes again at
  startup (in the background; an `index` call waits for it), and drops the entries of notes
  that are no longer index notes, so no note needs a new version. It does this for every
  layer, as the server and not under a caller's rights, and leaves a note alone when its
  entries already match its text. `index` itself never writes.
- `index` returns at most 2000 entries per call. When `has_more` is true, `next` is a
  cursor (`index_path` and `position` of the last entry): pass it back as `after` to read
  on, in the order of the index notes' paths and positions, whatever the size.

**Archiving.** An archived note keeps its path and its history. It is left out
of search and listings, appears in `export` marked archived so a mirror deletes
the file, and can be put again with its own version. `rename` is an archive of the
old path and a new note at the new one.

**Mirroring a folder.** `export` pages through a layer in order of change; pass
the `next_cursor` of the last page as `since` to receive only what changed after
it. `import` takes files as the truth. A file whose text is already stored is
unchanged and makes no version, so a full sync is cheap and can be repeated. With
`complete_prefix` set to a folder ending in `/`, such as `notes/` (a prefix that does not end in `/` is refused, so `notes` cannot sweep up `notes-old/`; an empty prefix is the whole layer), every live note under it that
is not among the files is archived, which is how a deleted file reaches the
store.

**Limits of a call.** An `import` takes at most 8 MiB of text in all its files and
is refused as a whole beyond that, so send a big folder in several calls. `export`
and `history` pages stop at about 4 MiB of text and say `has_more`.

**Text encoding.** The server stores the text it receives, and cannot see what it
was before it became text. A client that reads files must decode them as strict
UTF-8 and refuse a file that does not decode, rather than let a replacement
character (U+FFFD) stand in for bytes it could not read: that character would be
stored and exported as it is, and the file would change.

**A byte order mark** at the start of a note does not hide its frontmatter; it is
kept in the stored text like every other character.

**Search** is Postgres full text with the `simple` configuration over name,
description (weighted higher) and body, queried with `websearch_to_tsquery`. It
does not stem or drop words, so it behaves the same in any language, and it needs
no extension.

### Hearing about changes

When several assistants work on the same notes from different machines, each
needs to learn that another changed a note it is working on, without polling
and without missing a change while it was away. Every change writes one event,
in the same transaction as the change, to a log in the same database: layer,
path (and `from_path` for a rename), the new version, the kind (`created`,
`updated`, `renamed`, `archived`), the client token that made it, and when.
Events carry no text. A client receives an event only for a note it may read, by
the same layer rights as `get`. A topic is a filter, not an object: a layer, a
folder (`shared:notes/`) or one note (`shared:notes/a.md`); an open stream or a
saved cursor is the whole subscription.

Events older than `eventRetentionDays` are pruned. A cursor older than the
oldest event kept is refused (`gone` from the tool, `410` over HTTP): read the
layer again in full, then start from `now`. Two cases are not refused, because
nothing tells them from a fresh start: no `since` at all, and `since: 0`, which
begin at the oldest event still kept, so after pruning that is a partial
history. A client that needs all of it reads the layer with `export` and
follows from `now`.

**The feed starts empty.** The events table is created the first time the
server runs with this version, and nothing is written into it for notes that
already exist: there is no backfill. A client that wants what is stored lists or
exports the layer first (`export` pages through it), takes `next_cursor` from
`changes` with `since: "now"` before it starts reading, and follows from there.
Reading the cursor first and the notes second means a change made in between is
seen twice rather than missed.

There are three ways in, and the version check of `put` stays the guard that
catches whatever a client did not hear in time.

- **The `changes` tool** answers at once with the events after a cursor and a
  new `next_cursor`. `since: "now"` returns no events and the cursor to start
  from. It includes the caller's own changes unless `include_self` is false, so
  a mirror can see the number of its own write.
- **HTTP**, for an HTTP server (a stream, a long poll or a subscription each
  takes one of 16 places for a token and 256 for the server, and is ended after
  an hour; over the cap the answer is `429` with `Retry-After`, and an ended
  stream is resumed with `Last-Event-ID`): `GET /mcp/events?topic=shared:notes/` with the
  same bearer token. With `Accept: text/event-stream` it is a Server-Sent Events
  stream (`id` is the cursor, resumed with the standard `Last-Event-ID` header,
  with a heartbeat that keeps it open); without, a long poll that answers on the
  first event or after `wait` seconds (25 by default, at most 55). Both leave out
  the caller's own changes unless `include_self=1`. The server holds one
  Postgres `LISTEN` connection and fans a `NOTIFY` out to its open streams, and
  a stream catches up from the log when the connection was lost.
- **MCP resource updates**, for clients of protocol revision 2026-07-28: a note
  is the resource `notes://<layer>/<path>`, and a client may subscribe to one
  note, a folder (`notes://shared/notes/`) or a layer (`notes://shared/`) and
  is sent `notifications/resources/updated`. A client of an older revision has
  no session to subscribe in (the server keeps none) and is not offered
  subscriptions; it uses the tool or HTTP.

#### `mcp-notes watch`

```sh
mcp-notes watch shared:notes/ --url https://notes.example.net/mcp --token-file ~/.config/notes/token --once
```

Reads the stream and prints one JSON line for each change. The cursor is kept
for each server, topic, token and `--include-self` choice under `$XDG_STATE_HOME/notes/` (`~/.local/state/notes/`
when unset), so `--since` is optional. The client's own changes are left out
unless `--include-self`. Changes that arrive within `--window` seconds (30 by
default) of each other are printed together as one batch. `--once` exits after
the first batch; an agent runs it in the background and is woken when it exits.
The first change after a quiet spell is printed at once, and changes that follow
within the window wait and are printed together when it ends, so an agent is
told within a moment and a burst of writes costs one batch for each window.
The saved cursor only moves forward and is flushed to disk before it is
reported. Exit status 3 means the saved cursor is older than the events kept:
the file then holds a marker instead of a cursor, and a rerun is refused (again
with status 3) until the notes have been read in full and `--since now` is
given, so a start from the present cannot hide what was lost. It is a
subcommand of the server's own program, so `npx -y @foreverworks/mcp-notes watch ...`
works where the server is installed. `mcp-notes help`, `--help` and `-h` print
its usage instead of starting the server.

It reads the server's address and token from `--url` and `--token-file`, or from
`NOTES_URL` and `NOTES_TOKEN_FILE` (`NOTES_TOKEN` holds the token directly).

#### Agents working on the same note

1. Read the note with `get` and keep its `version`.
2. Start `mcp-notes watch <layer>:<path> --once` in the background.
3. Work. When the watcher exits it printed the changes: `get` the note again,
   merge, and continue from the new version.
4. Write with `put` and the version you hold. If another client wrote first
   without your watcher having woken yet, `put` is refused as `stale` and
   carries the current note; merge and try again.

## Limitations

- **No semantic search.** Search matches the words a note uses. Meaning-based
  search needs embeddings, which this server does not make.
- **One note, one writer at a time.** A stale write is refused, not merged; the
  client merges.
- **Old versions are read through `history`.** There is no tool to restore one:
  put its text as the new current version.
- **Writes are serialised.** All writers share one lock inside the database, which
  suits a store of notes and would not suit a high write rate.
- **No binary files and no attachments.** A note is text.
- **No per-note rights.** Rights are per client and layer.

## Other servers for notes

Searched 2026-12-11 (the MCP registry, GitHub). Most notes servers work on a
folder of markdown files or an Obsidian vault and keep an index beside it:
[Basic Memory](https://github.com/basicmachines-co/basic-memory) (Python,
markdown files with a local index) and several Obsidian servers, one of which,
[maxkuminov/obsidian-mcp](https://github.com/maxkuminov/obsidian-mcp), indexes a
vault into Postgres. Those keep the files as the source of truth on one machine.

This one keeps the notes themselves in Postgres, so several assistants on
different machines share one store, with a version number that stops one from
overwriting another, rights per client and layer, and an export and import that
mirror a folder exactly.
