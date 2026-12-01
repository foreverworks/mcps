/**
 * The search itself, as the source of a worker thread. A regular expression
 * that backtracks without end cannot be stopped from inside its own thread, so
 * drive_grep runs it here and terminates the thread at a deadline (grep.ts).
 * It is a string, run with `eval: true`, so it needs no file of its own and
 * works the same from source, from a test and from the built package.
 *
 * It reads the extracted text itself, a line at a time, and posts each match
 * as it finds it, so a stopped search still hands back what it had.
 */
export type WorkerInput = {
  readonly files: readonly { readonly id: string; readonly file: string }[];
  readonly pattern: string;
  readonly flags: string;
  readonly context: number;
  /** Stops after one more match than this, which is how truncation is known. */
  readonly max: number;
  readonly cut: number;
};

export type WorkerMatch = { readonly id: string; readonly line: number; readonly text: string; readonly before?: readonly string[]; readonly after?: readonly string[] };

export type WorkerMessage =
  | { readonly kind: "match"; readonly match: WorkerMatch }
  | { readonly kind: "searched"; readonly id: string }
  | { readonly kind: "unreadable"; readonly id: string }
  | { readonly kind: "done"; readonly truncated: boolean };

export const GREP_WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const { readFileSync } = require("node:fs");
const { files, pattern, flags, context, max, cut } = workerData;
const re = new RegExp(pattern, flags);
const clip = (line, at) => {
  if (line.length <= cut) return line;
  const start = Math.max(0, Math.min(at, line.length - cut));
  const end = Math.min(line.length, start + cut);
  return (start > 0 ? "\\u2026" : "") + line.slice(start, end) + (end < line.length ? "\\u2026" : "");
};
let found = 0;
let truncated = false;
searching: for (const { id, file } of files) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    parentPort.postMessage({ kind: "unreadable", id });
    continue;
  }
  const lines = text.split("\\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].endsWith("\\r") ? lines[i].slice(0, -1) : lines[i];
    const hit = re.exec(line);
    if (hit === null) continue;
    found += 1;
    if (found > max) {
      truncated = true;
      break searching;
    }
    const around = (from, to) => lines.slice(Math.max(0, from), Math.max(0, to)).map((l) => clip(l.endsWith("\\r") ? l.slice(0, -1) : l, 0));
    const match = { id, line: i + 1, text: clip(line, hit.index - Math.floor(cut / 3)) };
    if (context > 0) {
      const before = around(i - context, i);
      const after = around(i + 1, i + 1 + context);
      if (before.length > 0) match.before = before;
      if (after.length > 0) match.after = after;
    }
    parentPort.postMessage({ kind: "match", match });
  }
  parentPort.postMessage({ kind: "searched", id });
}
parentPort.postMessage({ kind: "done", truncated });
`;
