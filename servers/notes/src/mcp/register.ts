import { ResourceTemplate, type McpServer } from "@foreverworks/mcp-kit";
import { z } from "zod";

import type { Deps } from "../app/ports.js";
import { changes, DEFAULT_CHANGES, MAX_CHANGES } from "../app/usecases/changes.js";
import { archiveNote, getNote, listNotes, noteHistory, putNote, renameNote, searchNotes, MAX_LIST } from "../app/usecases/notes.js";
import { DEFAULT_INDEX, indexEntries, MAX_INDEX } from "../app/usecases/indexes.js";
import { exportLayer, importFiles, MAX_EXPORT } from "../app/usecases/sync.js";
import { parseNoteUri } from "../domain/events.js";
import { MAX_PATH } from "../domain/path.js";
import { fail, inputError } from "../domain/errors.js";
import { handled } from "./envelope.js";

const layer = z.string().trim().min(1).max(63).describe("The layer the note lives in, such as shared. A client sees only the layers it has a right to.");
const path = z.string().min(1).max(4 * MAX_PATH).describe(`The note's path inside its layer: relative, with / between folders, ending in .md, at most ${MAX_PATH} characters, no .. segment (notes/ideas.md).`);
const baseVersion = z.number().int().min(0).describe("The version you read (the version of get or list). 0 creates a new note.");
const since = z.number().int().min(0).describe("A cursor: the next_cursor of an earlier call. Only notes changed after it are returned.");

const FILE = z.strictObject({
  path: path,
  content: z.string().describe("The file's whole text, exactly as it is on disk: frontmatter, line endings and a final newline included."),
});

const TOPIC = z
  .strictObject({
    layer,
    path: path.optional().describe("Only this note, including a rename to or from it."),
    prefix: z.string().optional().describe("Only notes whose path starts with this, such as notes/ (a rename counts at both of its paths). Not together with path."),
  })
  .describe("What to watch: a layer, one note of it, or the notes under a path prefix. Omitted: every layer this client may read.");

/** The whole tool surface. */
export const registerAll = (server: McpServer, deps: Deps): void => {
  server.registerTool(
    "get",
    {
      title: "Get a note",
      description:
        "Read one note: its content exactly as stored, its version (pass it as base_version to change the note), sha256, whether it is archived, the " +
        "frontmatter, name, description and type worked out from the content, and its [[links]] with the path each resolves to (null when " +
        "it names no note). An archived note is returned too, marked archived.",
      inputSchema: { layer, path },
    },
    handled((a) => getNote(deps, a)),
  );

  server.registerTool(
    "list",
    {
      title: "List notes",
      description:
        "Notes without their content, oldest change first: layer, path, name, description, type, version, sha256, size and when and by whom it last changed. " +
        "Without a layer it covers every layer this client may read. Narrow by type (the frontmatter type), by a path prefix such as notes/, " +
        "or by since, the next_cursor of an earlier call, to see only what changed after it. Archived notes are left out unless include_archived. " +
        `Returns at most ${MAX_LIST} notes, next_cursor to continue from and has_more.`,
      inputSchema: {
        layer: layer.optional(),
        type: z.string().trim().min(1).optional().describe("Only notes whose frontmatter type (or metadata.type) is this."),
        prefix: z.string().optional().describe("Only paths that start with this, such as notes/ or projects/alpha/."),
        since: since.optional(),
        include_archived: z.boolean().optional().describe("Also list archived notes. Default false."),
        limit: z.number().int().min(1).max(MAX_LIST).optional().describe("How many notes at most. Default 100."),
      },
    },
    handled((a) => listNotes(deps, { ...(a.layer === undefined ? {} : { layer: a.layer }), ...(a.type === undefined ? {} : { type: a.type }), ...(a.prefix === undefined ? {} : { prefix: a.prefix }), ...(a.since === undefined ? {} : { since: a.since }), ...(a.include_archived === undefined ? {} : { includeArchived: a.include_archived }), ...(a.limit === undefined ? {} : { limit: a.limit }) })),
  );

  server.registerTool(
    "search",
    {
      title: "Search notes",
      description:
        "Full-text search over the name, description and body of live notes, best match first, each hit with a snippet around the match. Words are " +
        "matched as written, with no stemming, so search the form the note uses. Quote a phrase, put - before a word to exclude it, " +
        "and use or between alternatives. Only layers this client may read are searched.",
      inputSchema: {
        query: z.string().trim().min(1).max(500).describe('What to look for, in web-search syntax: words, "a phrase", -excluded, a or b.'),
        layer: layer.optional(),
        type: z.string().trim().min(1).optional().describe("Only notes of this frontmatter type."),
        limit: z.number().int().min(1).max(100).optional().describe("How many hits at most. Default 20."),
      },
    },
    handled((a) => searchNotes(deps, { query: a.query, ...(a.layer === undefined ? {} : { layer: a.layer }), ...(a.type === undefined ? {} : { type: a.type }), ...(a.limit === undefined ? {} : { limit: a.limit }) })),
  );

  server.registerTool(
    "index",
    {
      title: "Entries of index notes",
      description:
        "The lines of a layer's index notes (notes that list other notes, named by the layer's indexes setting) as a table, kept in step with the text on every write: " +
        "for each list item with a link to a .md note, its index_path, section (the nearest ## heading above it, or empty), position in that index note (from 1), " +
        "title (the link text), target (the note's path in the layer, resolved against the index note's folder), href (the link as written), hook (the text after the link, " +
        "without a leading : or dash; null when none) and line (the whole line as written). Narrow by index_path, section or target. With only target: every line, in any index note, " +
        "that points at that note; none means no index lists it, two or more mean it is listed twice. A note that is renamed is not rewritten in the index text, so its old target " +
        `stays until the index note is edited. Returns at most ${MAX_INDEX} entries, has_more and, when there are more, next to pass as after.`,
      inputSchema: {
        layer,
        index_path: path.optional().describe("Only the entries of this index note."),
        target: path.optional().describe("Only the entries that point at this note (its path in the layer)."),
        section: z.string().optional().describe("Only the entries under this ## heading, by its text; an empty string means before the first ## heading."),
        limit: z.number().int().min(1).max(MAX_INDEX).optional().describe(`How many entries at most. Default ${DEFAULT_INDEX}.`),
        after: z
          .object({ index_path: path, position: z.number().int().min(0) })
          .optional()
          .describe("Where the previous page stopped: pass its next back to read on, in the order of index_path and position."),
      },
    },
    handled((a) => indexEntries(deps, { layer: a.layer, ...(a.index_path === undefined ? {} : { indexPath: a.index_path }), ...(a.target === undefined ? {} : { target: a.target }), ...(a.section === undefined ? {} : { section: a.section }), ...(a.limit === undefined ? {} : { limit: a.limit }), ...(a.after === undefined ? {} : { after: { indexPath: a.after.index_path, position: a.after.position } }) })),
  );

  server.registerTool(
    "put",
    {
      title: "Write a note",
      description:
        "Create or replace a note with its whole text. base_version 0 creates it and is refused (exists) when a live note is already there; any other base_version " +
        "must be the note's current version, or the write is refused (stale) with the current note in the error, so you can merge and put again. " +
        "Putting the text the note already has changes nothing and keeps its version. An archived note is brought back by putting it with its own version. " +
        "Frontmatter, name, type and links are worked out from the text. Answers the new version and unresolved_links, the [[links]] that name no note; " +
        "a layer set to strict refuses a write that adds one (unresolved_links error).",
      inputSchema: {
        layer,
        path,
        content: z.string().describe("The note's whole text, exactly as it should be stored."),
        base_version: baseVersion,
      },
    },
    handled((a) => putNote(deps, { layer: a.layer, path: a.path, content: a.content, baseVersion: a.base_version })),
  );

  server.registerTool(
    "rename",
    {
      title: "Rename a note",
      description:
        "Move a note to a new path in the same layer, keeping its text. The old path becomes an archived note (so a mirror removes the old file) and the new " +
        "path starts a history of its own. Links by name or file name are settled again. Refused (stale) when base_version is not the note's current version, " +
        "and (exists) when a live note is already at new_path.",
      inputSchema: { layer, path, new_path: path.describe("The new path, by the same rules as path."), base_version: baseVersion.min(1).describe("The version you read. A note that exists has at least 1.") },
    },
    handled((a) => renameNote(deps, { layer: a.layer, path: a.path, newPath: a.new_path, baseVersion: a.base_version })),
  );

  server.registerTool(
    "archive",
    {
      title: "Archive a note",
      description:
        "Take a note out of search and listings without losing it: its versions stay and it can be put back. A mirror sees it as deleted. " +
        "Refused (stale) when base_version is not the note's current version. Archiving a note that is already archived changes nothing.",
      inputSchema: { layer, path, base_version: baseVersion.min(1).describe("The version you read. A note that exists has at least 1.") },
    },
    handled((a) => archiveNote(deps, { layer: a.layer, path: a.path, baseVersion: a.base_version })),
  );

  server.registerTool(
    "history",
    {
      title: "History of a note",
      description: "The versions of one note, newest first, each with its full text, sha256, whether it was archived, what made it (create, revive when a new note took an archived path, update, restore, rename or archive), when and by which client. A page holds at most about 4 MiB of text; has_more says older versions remain, and a smaller limit gets them.",
      inputSchema: { layer, path, limit: z.number().int().min(1).max(100).optional().describe("How many versions at most. Default 10.") },
    },
    handled((a) => noteHistory(deps, { layer: a.layer, path: a.path, ...(a.limit === undefined ? {} : { limit: a.limit }) })),
  );

  server.registerTool(
    "export",
    {
      title: "Export a layer",
      description:
        "Every note of a layer with its full text, in order of change, to keep a folder in step with the layer. Archived notes are included, marked archived, so the " +
        "mirror can delete them. Each file has path, content, sha256 (of the content's bytes), version and archived. Pass the next_cursor of the " +
        `last page as since to get only what changed after it; has_more says another page follows. A page holds at most ${MAX_EXPORT} notes and about 4 MiB.`,
      inputSchema: { layer, since: since.optional(), limit: z.number().int().min(1).max(MAX_EXPORT).optional().describe("How many notes at most. Default 100.") },
    },
    handled((a) => exportLayer(deps, { layer: a.layer, ...(a.since === undefined ? {} : { since: a.since }), ...(a.limit === undefined ? {} : { limit: a.limit }) })),
  );

  server.registerTool(
    "import",
    {
      title: "Import files into a layer",
      description:
        "Make a layer hold these files: the files are the truth, there is no base version. A file whose text is already stored is unchanged and gets no new version, " +
        "a new path is created, a changed one is updated, an archived one is brought back. deleted lists paths to archive. complete_prefix, a folder ending in / such as notes/ (or an empty string for the whole layer), says the files are every note under " +
        "that prefix (one full sync of a folder): live notes under it that are not in files are archived. Answers counts (created, updated, unchanged, archived), " +
        "refused (path and reason, for a bad path, a note over the size limit or a strict layer's dangling link) and warnings (notes with unresolved links). " +
        "One call takes at most 8 MiB of text in all its files, else it is refused (too_large) as a whole. " +
        "Running the same call twice changes nothing the second time.",
      inputSchema: {
        layer,
        files: z.array(FILE).max(1000).describe("The files, with the path each has in the layer. At most 1000 per call."),
        deleted: z.array(path).max(1000).optional().describe("Paths to archive."),
        complete_prefix: z.string().optional().describe("A folder ending in /, such as notes/: the files are all of its live notes. An empty string means the whole layer. Any other prefix is refused."),
      },
    },
    handled((a) => importFiles(deps, { layer: a.layer, files: a.files, ...(a.deleted === undefined ? {} : { deleted: a.deleted }), ...(a.complete_prefix === undefined ? {} : { completePrefix: a.complete_prefix }) })),
  );
  server.registerTool(
    "changes",
    {
      title: "Changes to notes",
      description:
        "What changed since a cursor, without waiting: one event per change (created, updated, renamed, archived) with layer, path, version, who made it and when, " +
        "never the note's text, oldest first. A rename is one event at the new path with from_path set to the old one. Only notes this client may read appear. " +
        "Call get to read a changed note, and pass its version as base_version to change it. since is the next_cursor of an earlier call; " +
        '"now" returns no events and the cursor to start watching from, and omitting it starts from the oldest event kept. ' +
        "A cursor older than the events kept (eventRetentionDays) is refused (gone): read the layer again in full, then start from now. " +
        "include_self (default true) says whether this client's own changes are included. " +
        `Returns at most ${MAX_CHANGES} events, next_cursor and has_more. Over HTTP, GET events below the MCP address (/mcp/events) streams or long-polls the same events.`,
      inputSchema: {
        topic: TOPIC.optional(),
        since: z.union([z.number().int().min(0), z.literal("now")]).optional().describe('A cursor: the next_cursor of an earlier call. "now": no events, and the cursor to start from.'),
        limit: z.number().int().min(1).max(MAX_CHANGES).optional().describe(`How many events at most. Default ${DEFAULT_CHANGES}.`),
        include_self: z.boolean().optional().describe("Also return changes this client made. Default true."),
      },
    },
    handled((a) =>
      changes(deps, {
        ...(a.topic === undefined ? {} : { topic: { layer: a.topic.layer, ...(a.topic.path === undefined ? {} : { path: a.topic.path }), ...(a.topic.prefix === undefined ? {} : { prefix: a.topic.prefix }) } }),
        ...(a.since === undefined ? {} : { since: a.since }),
        ...(a.limit === undefined ? {} : { limit: a.limit }),
        includeSelf: a.include_self ?? true,
      }),
    ),
  );

  // A note as a resource: what a client that subscribes (2026-07-28 `subscriptions/listen`) re-reads when told it changed.
  server.registerResource(
    "note",
    new ResourceTemplate("notes://{layer}/{+path}", { list: undefined }),
    { title: "A note", description: "One note's text, by layer and path. Subscribe to a note, to a folder (notes://layer/folder/) or to a layer (notes://layer/) to be told when it changes.", mimeType: "text/markdown" },
    async (uri) => {
      const named = parseNoteUri(uri.href);
      if (named === undefined) return fail(inputError(`${uri.href} is not a note: use notes://<layer>/<path>.md`));
      const note = await getNote(deps, named);
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: note.content }] };
    },
  );
};
