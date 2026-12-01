import { Worker } from "node:worker_threads";

import type { Deps } from "../../app/ports.js";
import { apiError, fail, inputError } from "../../domain/errors.js";
import { textPath } from "../store.js";
import { GREP_WORKER, type WorkerInput, type WorkerMatch, type WorkerMessage } from "./grepWorker.js";
import { open, type Scope, select, whyNotOk } from "./select.js";

export const MAX_PATTERN = 1000;
export const DEFAULT_DEADLINE_MS = 10_000;
/** A line is cut to about this many characters around its match. */
export const LINE_CUT = 500;
/** The files with no text that an answer lists by name; the rest are counted. */
const LISTED_WITHOUT_TEXT = 50;

export type GrepArgs = Scope & {
  readonly pattern: string;
  readonly ignoreCase: boolean;
  readonly fixedStrings: boolean;
  readonly context: number;
  readonly maxMatches: number;
  readonly asOf: string;
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type Outcome = { readonly matches: readonly WorkerMatch[]; readonly searched: ReadonlySet<string>; readonly unreadable: ReadonlySet<string>; readonly truncated: boolean; readonly timedOut: boolean };

/** Runs the worker to its end or to the deadline, whichever comes first, and answers what it had found. */
const search = (input: WorkerInput, deadlineMs: number): Promise<Outcome> =>
  new Promise((resolve, reject) => {
    const worker = new Worker(GREP_WORKER, { eval: true, workerData: input });
    const matches: WorkerMatch[] = [];
    const searched = new Set<string>();
    const unreadable = new Set<string>();
    let truncated = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void worker.terminate();
    }, deadlineMs);
    worker.on("message", (message: WorkerMessage) => {
      if (message.kind === "match") matches.push(message.match);
      else if (message.kind === "searched") searched.add(message.id);
      else if (message.kind === "unreadable") unreadable.add(message.id);
      else truncated = message.truncated;
    });
    worker.on("error", (error) => {
      clearTimeout(timer);
      reject(apiError(0, `the search worker failed: ${String(error).slice(0, 200)}`));
    });
    worker.on("exit", () => {
      clearTimeout(timer);
      resolve({ matches, searched, unreadable, truncated, timedOut });
    });
  });

/**
 * A regular expression over the extracted text of a subtree, line by line. The
 * pattern may be hostile or merely unlucky, so it never runs on this thread:
 * a worker runs it, and a search past its deadline is cut off and answers what
 * it had, marked `timed_out`.
 */
export const driveGrep = async (deps: Deps, args: GrepArgs) => {
  if (args.pattern === "") return fail(inputError("pattern is empty: give the text or regular expression to search for"));
  if (args.pattern.length > MAX_PATTERN) return fail(inputError(`pattern is ${args.pattern.length} characters; the most is ${MAX_PATTERN}`));
  const source = args.fixedStrings ? escapeRegExp(args.pattern) : args.pattern;
  const flags = args.ignoreCase ? "i" : "";
  try {
    new RegExp(source, flags);
  } catch (thrown) {
    return fail(inputError(`pattern is not a valid regular expression: ${thrown instanceof Error ? thrown.message : String(thrown)} (fixed_strings: true searches for the text as it is)`));
  }
  const { view, freshness, replica } = await open(deps, args.asOf);
  const { files, missing } = select(view, args);
  if (missing.length > 0 && files.length === 0) return fail(inputError(`the replica holds none of ${missing.slice(0, 5).join(", ")}`));
  const searchable = files.filter(({ entry }) => entry.text !== null);
  const without = files.filter(({ entry }) => entry.text === null);
  const outcome = await search(
    {
      files: searchable.map(({ entry }) => ({ id: entry.id, file: textPath(replica.store.root, (entry.text as { sha256: string }).sha256) })),
      pattern: source,
      flags,
      context: args.context,
      max: args.maxMatches,
      cut: LINE_CUT,
    },
    replica.grepDeadlineMs ?? DEFAULT_DEADLINE_MS,
  );
  const pathOf = new Map(files.map(({ entry }) => [entry.id, entry.path]));
  return {
    replica: freshness,
    matches: outcome.matches.map((m) => ({ path: pathOf.get(m.id) ?? "", ...m })),
    files_searched: outcome.searched.size,
    files_without_text: without.length,
    ...(without.length === 0
      ? {}
      : {
          without_text: without.slice(0, LISTED_WITHOUT_TEXT).map(({ entry }) => ({
            path: entry.path,
            id: entry.id,
            state: entry.state,
            ...(entry.state === "ok" ? { why: "no text could be extracted from it (an image or an archive, say)" } : { why: whyNotOk(entry) }),
          })),
        }),
    ...(outcome.unreadable.size > 0 ? { files_unreadable: outcome.unreadable.size } : {}),
    ...(missing.length > 0 ? { not_in_replica: missing } : {}),
    truncated: outcome.truncated,
    timed_out: outcome.timedOut,
    ...(outcome.timedOut
      ? { note: `the search stopped at its deadline (${(replica.grepDeadlineMs ?? DEFAULT_DEADLINE_MS) / 1000} s) with ${outcome.searched.size} of ${searchable.length} files searched: narrow the folder or glob, or simplify the pattern` }
      : {}),
  };
};
