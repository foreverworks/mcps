import { parse } from "yaml";

/**
 * A note is a markdown file kept byte for byte. Its frontmatter is the YAML
 * between a first line `---` and the next line `---`; everything is split
 * without changing a character, so `head + body` is always the content.
 */
export type Split = {
  /** The text between the two `---` lines, or undefined when the file has no frontmatter. */
  readonly yaml: string | undefined;
  /** Everything up to where the body starts: the fences, the YAML and their line ends. */
  readonly head: string;
  readonly body: string;
};

const FENCED = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/u;

const BOM = "\uFEFF";

/** A leading byte order mark does not hide the frontmatter; it stays in `head`, so nothing is lost. */
export const splitFrontmatter = (content: string): Split => {
  const bom = content.startsWith(BOM) ? BOM.length : 0;
  const found = FENCED.exec(content.slice(bom));
  if (found === null) return { yaml: undefined, head: "", body: content };
  const head = content.slice(0, bom) + found[0];
  return { yaml: found[1] ?? "", head, body: content.slice(head.length) };
};

export type Frontmatter = Readonly<Record<string, unknown>>;

const isPlainObject = (value: unknown): value is Frontmatter => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The parsed frontmatter as plain JSON, or null when there is none, it is not a
 * mapping, it does not parse or Postgres could not store it. Never an error:
 * a note with broken frontmatter is still a note.
 */
export const parseFrontmatter = (yaml: string | undefined): Frontmatter | null => {
  if (yaml === undefined) return null;
  try {
    const value: unknown = parse(yaml, { maxAliasCount: 100 });
    if (!isPlainObject(value)) return null;
    const json = JSON.stringify(value);
    // jsonb cannot hold a NUL character.
    if (json.includes("\\u0000")) return null;
    return JSON.parse(json) as Frontmatter;
  } catch {
    return null;
  }
};

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);

/** `type` of the frontmatter, else `metadata.type`; any non-empty string. */
export const typeOf = (frontmatter: Frontmatter | null): string | null => {
  if (frontmatter === null) return null;
  const direct = text(frontmatter["type"]);
  if (direct !== null) return direct;
  const metadata = frontmatter["metadata"];
  return isPlainObject(metadata) ? text(metadata["type"]) : null;
};

export const nameOf = (frontmatter: Frontmatter | null): string | null => (frontmatter === null ? null : text(frontmatter["name"]));
export const descriptionOf = (frontmatter: Frontmatter | null): string | null => (frontmatter === null ? null : text(frontmatter["description"]));
