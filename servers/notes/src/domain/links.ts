/** A note that links may point to, in one layer. */
export type Candidate = {
  readonly path: string;
  readonly name: string | null;
  readonly stem: string;
};

export type Resolution = {
  readonly target: string;
  readonly path: string | null;
};

const LINK = /\[\[([^[\]|\n]+)(?:\|[^\]\n]*)?\]\]/gu;

/** Each `[[target]]` or `[[target|shown text]]` of a body, once, in order of first appearance. */
export const extractLinks = (body: string): readonly string[] => {
  const seen = new Set<string>();
  for (const match of body.matchAll(LINK)) {
    const target = (match[1] ?? "").trim();
    if (target !== "") seen.add(target);
  }
  return [...seen];
};

/** A note whose name is the target wins over one whose file stem is; ties go to the first path. */
export const resolveLink = (target: string, candidates: readonly Candidate[]): string | null => {
  const sorted = [...candidates].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sorted.find((c) => c.name === target)?.path ?? sorted.find((c) => c.stem === target)?.path ?? null;
};

export const resolveLinks = (targets: readonly string[], candidates: readonly Candidate[]): readonly Resolution[] =>
  targets.map((target) => ({ target, path: resolveLink(target, candidates) }));

export const unresolvedOf = (resolutions: readonly Resolution[]): readonly string[] => resolutions.filter((r) => r.path === null).map((r) => r.target);

/**
 * The link texts whose resolution may change when a note changes: its name and
 * stem before and after, when it was or is live. A plain edit that keeps both
 * changes none.
 */
export const affectedTexts = (before: Candidate | undefined, after: Candidate | undefined): readonly string[] => {
  if (before !== undefined && after !== undefined && before.name === after.name && before.stem === after.stem && before.path === after.path) return [];
  const texts = new Set<string>();
  for (const c of [before, after]) {
    if (c === undefined) continue;
    texts.add(c.stem);
    if (c.name !== null) texts.add(c.name);
  }
  return [...texts];
};
