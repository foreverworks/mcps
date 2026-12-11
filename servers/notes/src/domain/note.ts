import { createHash } from "node:crypto";

import { descriptionOf, nameOf, parseFrontmatter, splitFrontmatter, typeOf, type Frontmatter } from "./frontmatter.js";
import { hasLoneSurrogate, stemOf } from "./path.js";

export type LinkView = {
  /** The text between [[ and ]] (before a |). */
  readonly target: string;
  /** The path of the note it names in the same layer, or null. */
  readonly resolved: string | null;
};

/** A note as stored and returned. */
export type NoteRecord = {
  readonly layer: string;
  readonly path: string;
  readonly content: string;
  readonly sha256: string;
  readonly version: number;
  readonly seq: number;
  readonly archived: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly name: string | null;
  readonly description: string | null;
  readonly type: string | null;
  readonly frontmatter: Frontmatter | null;
  readonly body: string;
  readonly links: readonly LinkView[];
};

/** What is worked out from a note's text on every write; clients never send it. */
export type Derived = {
  readonly frontmatter: Frontmatter | null;
  readonly name: string | null;
  readonly description: string | null;
  readonly type: string | null;
  readonly body: string;
  readonly sha256: string;
  readonly stem: string;
};

export const sha256Of = (content: string): string => createHash("sha256").update(content, "utf8").digest("hex");

export const deriveNote = (path: string, content: string): Derived => {
  const { yaml, body } = splitFrontmatter(content);
  const frontmatter = parseFrontmatter(yaml);
  return {
    frontmatter,
    name: nameOf(frontmatter),
    description: descriptionOf(frontmatter),
    type: typeOf(frontmatter),
    body,
    sha256: sha256Of(content),
    stem: stemOf(path),
  };
};

/** Why a note's text cannot be kept, or undefined. Size is checked apart (`tooLarge`). */
export const contentProblem = (content: unknown): string | undefined => {
  if (typeof content !== "string") return "the content must be text";
  if (content.includes("\u0000")) return "the content has a NUL character, which a text column cannot keep";
  if (hasLoneSurrogate(content)) return "the content has an unpaired surrogate, so it is not valid UTF-8 text";
  return undefined;
};

export const byteLength = (content: string): number => Buffer.byteLength(content, "utf8");

/** A note as a client reads it: snake_case, with no body (it is inside `content`). */
export type NoteView = {
  readonly layer: string;
  readonly path: string;
  readonly content: string;
  readonly version: number;
  readonly sha256: string;
  readonly archived: boolean;
  readonly seq: number;
  readonly name: string | null;
  readonly description: string | null;
  readonly type: string | null;
  readonly frontmatter: Frontmatter | null;
  readonly links: readonly LinkView[];
  readonly created_at: string;
  readonly updated_at: string;
  readonly updated_by: string;
};

export const toView = (note: NoteRecord): NoteView => ({
  layer: note.layer,
  path: note.path,
  content: note.content,
  version: note.version,
  sha256: note.sha256,
  archived: note.archived,
  seq: note.seq,
  name: note.name,
  description: note.description,
  type: note.type,
  frontmatter: note.frontmatter,
  links: note.links,
  created_at: note.createdAt,
  updated_at: note.updatedAt,
  updated_by: note.updatedBy,
});
