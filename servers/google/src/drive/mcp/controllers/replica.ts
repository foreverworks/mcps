import { noteHandedBack } from "@foreverworks/mcp-kit";
import { z } from "zod";

import { driveGrep, MAX_PATTERN } from "../../replica/tools/grep.js";
import { drivePack, PACK_FORMATS } from "../../replica/tools/pack.js";
import { DEFAULT_MAX_BYTES, driveReadMany, MAX_MAX_BYTES } from "../../replica/tools/readMany.js";
import { driveStat } from "../../replica/tools/stat.js";
import { driveReplicaStatus } from "../../replica/tools/status.js";
import { driveTree } from "../../replica/tools/tree.js";
import { handled } from "../envelope.js";
import type { Registrar } from "./types.js";

const asOf = z
  .string()
  .default("")
  .describe('A day, "YYYY-MM-DD" (UTC): answer from the snapshot of Drive at the end of that day. Empty is now.');
const path = z.string().default("").describe('A folder under My Drive, e.g. "Projects/Alpha". Empty is the root. A folder whose name holds a slash is reachable only by folder_id.');
const folderId = z.string().default("").describe("A folder's id. Takes precedence over path.");
const glob = z
  .array(z.string().min(1).max(500))
  .max(20)
  .default([])
  .describe('Patterns matched against each path inside the folder: * (not across folders), ** (across them), ?, {a,b} and [abc]. "**/*.md" is every .md file at any depth; "*.md" only those directly in the folder. A file matching any pattern is kept.');
const ids = z.array(z.string().min(1)).max(500).default([]);
const live = z.boolean().default(false).describe("Read Drive itself instead of the replica: for a file that changed in the last minutes. Costs Drive API quota.");

/** Where a pack lands: the downloads folder, which is where download_file saves too. */
export const registerReplica: Registrar = (server, deps) => {
  const where = deps.downloads === undefined ? "this server's downloads folder (none is configured here)" : deps.downloads.dir;

  server.registerTool(
    "drive_tree",
    {
      title: "List a whole folder tree from the Drive replica",
      description:
        "Everything under a folder, at any depth, in one call, from the local replica of Drive: flat entries with the path " +
        "inside the folder, id, mimeType, size, modified and state, sorted by path, with counts and `truncated`. " +
        "Prefer it to list_folder and find_files when you want a subtree at once: no API quota, no call per folder. " +
        "It only knows Drive as of the last sync, and the `replica` field says how old that is; for a file that just changed use list_folder or describe_file. " +
        "state is ok when the replica holds the content, otherwise excluded, too_large, export_failed or pending. Pass as_of for an earlier day.",
      inputSchema: {
        path,
        folder_id: folderId,
        depth: z.number().int().min(1).max(100).default(10).describe("How many levels down: 1 is the folder's own children."),
        glob,
        include_folders: z.boolean().default(true).describe("False lists files only."),
        limit: z.number().int().min(1).max(20000).default(2000).describe("The most entries returned; counts still cover every match."),
        as_of: asOf,
      },
    },
    handled((args: { path: string; folder_id: string; depth: number; glob: string[]; include_folders: boolean; limit: number; as_of: string }) =>
      driveTree(deps, { path: args.path, folderId: args.folder_id, depth: args.depth, glob: args.glob, includeFolders: args.include_folders, limit: args.limit, asOf: args.as_of }),
    ),
  );

  server.registerTool(
    "drive_grep",
    {
      title: "Search the text of Drive files in the replica",
      description:
        "A regular expression over the extracted text of every file under a folder (or of the files whose ids you give), line by line, " +
        "from the local replica: Docs, Sheets, Slides, PDFs, Office and OpenDocument files, plain text. Returns each match with its file's path and id, " +
        "the line number, the line (cut to about 500 characters around the match) and optional lines of context, " +
        "plus how many files were searched and which had no text (an image, an archive, a file the replica did not copy). " +
        "Prefer it to find_files with full_text when you need the lines themselves, an exact pattern, or a search across a whole subtree without spending API quota. " +
        "The pattern runs in a worker with a 10 second deadline, so a runaway pattern costs a `timed_out` answer with what it found, never a hung server. " +
        "It searches Drive as of the last sync (see `replica`); a file that changed in the last minutes may still show its old text.",
      inputSchema: {
        pattern: z.string().min(1).max(MAX_PATTERN).describe("A JavaScript regular expression, tested on each line; with fixed_strings, the text itself."),
        path,
        folder_id: folderId,
        ids: ids.describe("Search these files, or these folders' files, instead of a folder."),
        glob,
        ignore_case: z.boolean().default(false),
        fixed_strings: z.boolean().default(false).describe("Search for the pattern as plain text, not a regular expression."),
        context: z.number().int().min(0).max(10).default(0).describe("Lines to show before and after each match."),
        max_matches: z.number().int().min(1).max(2000).default(200),
        as_of: asOf,
      },
    },
    handled(
      (args: { pattern: string; path: string; folder_id: string; ids: string[]; glob: string[]; ignore_case: boolean; fixed_strings: boolean; context: number; max_matches: number; as_of: string }) =>
        driveGrep(deps, {
          pattern: args.pattern,
          path: args.path,
          folderId: args.folder_id,
          ids: args.ids,
          glob: args.glob,
          ignoreCase: args.ignore_case,
          fixedStrings: args.fixed_strings,
          context: args.context,
          maxMatches: args.max_matches,
          asOf: args.as_of,
        }),
    ),
  );

  server.registerTool(
    "drive_read_many",
    {
      title: "Read the text of many Drive files at once",
      description:
        "The text of many files in one call, from the local replica: name them by ids and paths, or give a folder and a glob. " +
        "Each file comes back with its path, state and text, in order, until max_bytes of text in all is spent; the rest are listed as not_read to ask for next. " +
        "Prefer it to read_doc in a loop when you need several files, and to drive_grep when you want whole files rather than matching lines. " +
        "A file the replica holds no content for (excluded, too large, not exportable, still pending) or that has no text says so in its `error`. " +
        "Pass live: true to read the files from Drive itself instead: a Doc as Markdown, a Sheet as CSV, Slides as plain text, anything else downloaded (up to 50 MB) and extracted. " +
        "Use that for a file that changed in the last minutes; the `replica` field says how old the replica is.",
      inputSchema: {
        ids: ids.describe("File ids (a folder id reads every file under it)."),
        paths: z.array(z.string().min(1)).max(500).default([]).describe("File paths under My Drive."),
        path,
        folder_id: folderId,
        glob,
        max_bytes: z.number().int().min(1).max(MAX_MAX_BYTES).default(DEFAULT_MAX_BYTES).describe("The most text returned in all, in bytes."),
        live,
        as_of: asOf,
      },
    },
    handled((args: { ids: string[]; paths: string[]; path: string; folder_id: string; glob: string[]; max_bytes: number; live: boolean; as_of: string }) =>
      driveReadMany(deps, { ids: args.ids, paths: args.paths, path: args.path, folderId: args.folder_id, glob: args.glob, maxBytes: args.max_bytes, live: args.live, asOf: args.as_of }),
    ),
  );

  server.registerTool(
    "drive_pack",
    {
      title: "Pack Drive files from the replica into one archive",
      description:
        `Write a folder (with an optional glob) or a list of files from the local replica as one zip or tar into ${where}, and prove it: ` +
        "the answer has the archive's path, size and SHA-256, how many files went in and which were skipped and why. " +
        "A MANIFEST.json at the top of the archive lists every selected item with its id, path, archive path, mimeType, md5, sha256, size, modified, state and stored object, " +
        "so a file the replica could not hold (excluded, too large, not exportable) is listed there and left out. " +
        "A Google Doc, Sheet or deck goes in as the office format the replica exported (Plan.docx), any other file byte for byte, each checked against its SHA-256 before it is written. " +
        "Names inside are made safe: no .., no slashes, two files with one name in a folder each carry their id. " +
        "Prefer it to download_file in a loop when you want a subtree on disk, and for hand-off to another tool; " +
        "it refuses a selection over the pack limit (DRIVE_REPLICA_PACK_MAX_BYTES) before writing anything. It reads the replica as of its last sync (see `replica`).",
      inputSchema: {
        path,
        folder_id: folderId,
        ids: ids.describe("Pack these files (a folder's files with it) instead of a folder."),
        glob,
        format: z.enum(PACK_FORMATS).default("zip"),
        save_dir: z.string().default("").describe(`A folder inside ${where} to save into; empty is ${where} itself.`),
        filename: z.string().default("").describe("The archive's name; defaults to drive-pack-<date>-<time>."),
        as_of: asOf,
      },
    },
    handled(async (args: { path: string; folder_id: string; ids: string[]; glob: string[]; format: "zip" | "tar"; save_dir: string; filename: string; as_of: string }) => {
      const packed = await drivePack(deps, {
        path: args.path,
        folderId: args.folder_id,
        ids: args.ids,
        glob: args.glob,
        format: args.format,
        saveDir: args.save_dir,
        filename: args.filename,
        asOf: args.as_of,
      });
      noteHandedBack(packed.path, packed.bytes);
      return packed;
    }),
  );

  server.registerTool(
    "drive_stat",
    {
      title: "Size, checksums and state of Drive files",
      description:
        "One call for the metadata of one or many files by id or path: name, mimeType, size, md5, sha256, modified time, whether the replica holds the content (state, and reason when it does not), " +
        "the stored object's SHA-256 and the export format of a Google file. Prefer it to describe_file when you have several files, or want to know whether a file is in the replica before reading or packing it. " +
        "Pass live: true to ask Drive itself for each (the answer then says it came from Drive).",
      inputSchema: {
        ids: ids,
        paths: z.array(z.string().min(1)).max(500).default([]).describe("Paths under My Drive."),
        live,
        as_of: asOf,
      },
    },
    handled((args: { ids: string[]; paths: string[]; live: boolean; as_of: string }) => driveStat(deps, { ids: args.ids, paths: args.paths, live: args.live, asOf: args.as_of })),
  );

  server.registerTool(
    "drive_replica_status",
    {
      title: "How fresh the Drive replica is",
      description:
        "The replica's own report: when it last synced and whether that is stale, whether the last cycle failed, whether the first pull is still running, " +
        "how many files and folders it holds by state, which days it has a snapshot for (the as_of values the other replica tools take) and when its manifest was published. " +
        "Call it first when an answer from drive_tree, drive_grep or drive_read_many matters and you want to know how far to trust it.",
      inputSchema: {},
    },
    handled(() => driveReplicaStatus(deps)),
  );
};
