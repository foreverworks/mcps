import { parse } from "yaml";

import type { DescriptionInput } from "./document.js";

/**
 * A markdown file that describes its own document, for a collection of a kind other than `file`: YAML
 * frontmatter between a first line `---` and the next line `---`, whose `rag` key holds the reference,
 * version, metadata and (for a kind with intervals) validity:
 *
 *   ---
 *   rag:
 *     ref: github-issue:example/project#12
 *     version: 2026-01-31T09:30:00Z
 *     meta: { repo: example/project, number: 12, state: open, created: ..., updated: ... }
 *   ---
 *
 * The frontmatter is not indexed: only the body after it is read and embedded. Pure.
 */

const FENCED = /^﻿?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/u;

const RAG_KEYS: ReadonlySet<string> = new Set(["ref", "version", "meta", "valid_from", "valid_to"]);

export type Frontmatter = { readonly ok: true; readonly description: DescriptionInput; readonly body: string } | { readonly ok: false; readonly error: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The `rag` block of a markdown file and the body below its frontmatter, or why the file does not describe a document. */
export const readFrontmatter = (text: string): Frontmatter => {
  const found = FENCED.exec(text);
  if (found === null) return { ok: false, error: "it has no YAML frontmatter with a rag block (a first line ---, rag: with ref, version and meta, and a line ---)" };
  let value: unknown;
  try {
    // The core schema: a date stays the text it is written as, as the fields expect.
    value = parse(found[1] ?? "", { maxAliasCount: 100, schema: "core" });
  } catch (thrown) {
    return { ok: false, error: `its frontmatter is not YAML (${thrown instanceof Error ? thrown.message.split("\n")[0] ?? "" : "unreadable"})` };
  }
  const block = isObject(value) ? value["rag"] : undefined;
  if (!isObject(block)) return { ok: false, error: "its frontmatter has no rag block (rag: with ref, version and meta)" };
  const extra = Object.keys(block).find((k) => !RAG_KEYS.has(k));
  if (extra !== undefined) return { ok: false, error: `rag.${extra} is not a key of the rag block (${[...RAG_KEYS].join(", ")})` };
  return { ok: true, description: block, body: text.slice(found[0].length) };
};
