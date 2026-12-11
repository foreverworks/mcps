import { byteLength, contentProblem, sha256Of } from "./note.js";
import { pathProblem } from "./path.js";

export type FileIn = { readonly path: string; readonly content: string };

export type Refusal = { readonly path: string; readonly reason: string };

export type Accepted = FileIn & { readonly sha256: string };

/**
 * The files of an import split into those that can be applied and those
 * refused with a reason: a bad path, text a text column cannot keep, a note
 * over the size limit, a path the call already named. The first of a duplicated
 * path wins.
 */
export const classifyFiles = (files: readonly FileIn[], maxBytes: number): { readonly accepted: readonly Accepted[]; readonly refused: readonly Refusal[] } => {
  const accepted: Accepted[] = [];
  const refused: Refusal[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const reason = pathProblem(file.path) ?? contentProblem(file.content) ?? (byteLength(file.content) > maxBytes ? `the note is larger than ${maxBytes} bytes` : undefined);
    if (reason !== undefined) refused.push({ path: file.path, reason });
    else if (seen.has(file.path)) refused.push({ path: file.path, reason: "the path appears twice in this call; the first one was used" });
    else accepted.push({ ...file, sha256: sha256Of(file.content) });
    seen.add(file.path);
  }
  return { accepted, refused };
};

export type Known = { readonly sha256: string; readonly archived: boolean };

/** What an import does with a file, given what the layer holds at its path. */
export const planFile = (known: Known | undefined, sha256: string): "create" | "update" | "unchanged" =>
  known === undefined ? "create" : known.archived || known.sha256 !== sha256 ? "update" : "unchanged";

/** Live paths under a prefix that a full sync of that prefix did not name: the ones to archive. */
export const missingUnderPrefix = (prefix: string, live: readonly string[], named: ReadonlySet<string>): readonly string[] =>
  live.filter((path) => path.startsWith(prefix) && !named.has(path));
