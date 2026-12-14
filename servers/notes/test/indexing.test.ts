import { describe, expect, it } from "vitest";

import { globProblem, matchesAny } from "../src/domain/glob.js";
import { parseIndex, resolveHref } from "../src/domain/indexing.js";

const parse = (text: string, path = "docs/index.md") => parseIndex(path, text);
const brief = (text: string, path?: string) => parse(text, path).map((e) => [e.section, e.position, e.title, e.target, e.hook]);

describe("parsing an index note", () => {
  it("reads a link, its section, its position and its hook", () => {
    const text = ["# Notes", "", "- [Intro](intro.md): where to start", "", "## Setup", "", "- [Install](setup/install.md) - how to install", "- [Config](setup/config.md) – the file", "* [Run](run.md) — start it", "1. [Stop](stop.md)", "", "## Empty", "", "## More", "+ [Last](last.md) :tight"].join("\n");
    expect(brief(text)).toEqual([
      ["", 1, "Intro", "docs/intro.md", "where to start"],
      ["Setup", 2, "Install", "docs/setup/install.md", "how to install"],
      ["Setup", 3, "Config", "docs/setup/config.md", "the file"],
      ["Setup", 4, "Run", "docs/run.md", "start it"],
      ["Setup", 5, "Stop", "docs/stop.md", null],
      ["More", 6, "Last", "docs/last.md", "tight"],
    ]);
  });

  it("keeps the line and the link as written", () => {
    const [entry] = parse("## S\n- [A b](a%20b.md#top \"A title\"): hook  \n");
    expect(entry).toEqual({ section: "S", position: 1, title: "A b", target: "docs/a b.md", href: "a%20b.md#top", hook: "hook", line: "- [A b](a%20b.md#top \"A title\"): hook  " });
  });

  it("reads items at any depth, and a section is the nearest ## heading whatever lies between", () => {
    const text = "## Top\n- [A](a.md)\n  - [B](b.md): nested\n    1. [C](c.md)\n### Sub\n- [D](d.md)\n# Title\n- [E](e.md)\n##### Deep\n- [F](f.md)";
    expect(brief(text, "index.md").map((r) => [r[0], r[2]])).toEqual([["Top", "A"], ["Top", "B"], ["Top", "C"], ["Top", "D"], ["Top", "E"], ["Top", "F"]]);
  });

  it("resolves targets against the index note's folder", () => {
    const text = "- [a](a.md)\n- [b](./sub/b.md)\n- [c](../c.md)\n- [d](/d.md)\n- [e](sub/../e.md)\n- [f](../../../out.md)";
    expect(parse(text, "x/y/index.md").map((e) => e.target)).toEqual(["x/y/a.md", "x/y/sub/b.md", "x/c.md", "d.md", "x/y/e.md"]);
    expect(parse("- [a](../a.md)", "index.md")).toEqual([]);
  });

  it("ignores links that are not notes of the layer", () => {
    const text = [
      "- [web](https://example.com/a.md)",
      "- [mail](mailto:a@example.com)",
      "- [anchor](#top)",
      "- [image](pic.png)",
      "- [dir](folder/)",
      "- ![img](x.md)",
      "- [wiki]]",
      "- [[wikilink]]",
      "- [](empty.md)",
      "- [ref][r]",
      "- plain text",
      "[not a list item](free.md)",
    ].join("\n");
    expect(parse(text)).toEqual([]);
  });

  it("takes the first link to a note of an item, skipping ones that are not, and keeps the rest of the line as the hook", () => {
    const [entry, ...rest] = parse("- [site](https://example.com) then [A](a.md) and [B](b.md)");
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ title: "A", target: "docs/a.md", hook: "and [B](b.md)" });
  });

  it("does not read code: fenced blocks, indented fences, code spans", () => {
    const text = ["```md", "- [fenced](fenced.md)", "## Not a heading", "```", "~~~", "- [tilde](tilde.md)", "~~~", "- `[span](span.md)` text [real](real.md): `[x](y.md)` kept", "- ``[double](d.md)`` only code"].join("\n");
    expect(brief(text)).toEqual([["", 1, "real", "docs/real.md", "`[x](y.md)` kept"]]);
  });

  it("keeps a code span in the link text as written, and still ignores a link inside a code span", () => {
    const text = ["- [`MEMORY.md`](MEMORY.md): top", "- [Foo `x`](foo.md)", "- [`a]b`](c.md) - brackets in code", "- `[nope](nope.md)` and [`real`](real.md)"].join("\n");
    expect(brief(text, "index.md")).toEqual([
      ["", 1, "`MEMORY.md`", "MEMORY.md", "top"],
      ["", 2, "Foo `x`", "foo.md", null],
      ["", 3, "`a]b`", "c.md", "brackets in code"],
      ["", 4, "`real`", "real.md", null],
    ]);
  });

  it("does not read HTML comments, on one line or over several", () => {
    const text = ["<!-- - [gone](gone.md) -->", "- [A](a.md) <!-- note --> kept", "<!--", "## Hidden", "- [B](b.md)", "-->", "- [C](c.md): after", "- [D](d.md): hook <!-- trailing", "- [E](e.md)", "-->", "- [F](f.md)", "- `<!--` [G](g.md)", "- [H](h.md)"].join("\n");
    expect(brief(text, "index.md")).toEqual([
      ["", 1, "A", "a.md", "kept"],
      ["", 2, "C", "c.md", "after"],
      ["", 3, "D", "d.md", "hook"],
      ["", 4, "F", "f.md", null],
      ["", 5, "G", "g.md", null],
      ["", 6, "H", "h.md", null],
    ]);
    expect(parse("- [A](a.md) <!-- never closed\n- [B](b.md)").map((e) => e.title)).toEqual(["A"]);
  });

  it("does not read an indented code block, but reads nested list items at the same indentation, and not a line that continues a paragraph", () => {
    const text = ["Intro", "", "    - [code](code.md)", "    - [more](more.md)", "", "## List", "- [A](a.md)", "", "    - [B](b.md)", "\t- [C](c.md)", "", "paragraph", "    - [continued](cont.md)", "", "    - [code2](code2.md)", "", "- [D](d.md)"].join("\n");
    expect(brief(text, "index.md").map((r) => r[2])).toEqual(["A", "B", "C", "D"]);
  });

  it("a fence needs a closing fence of its own kind, and one left open hides the rest", () => {
    expect(parse("````\n```\n- [a](a.md)\n````\n- [b](b.md)").map((e) => e.title)).toEqual(["b"]);
    expect(parse("```\n- [a](a.md)\n~~~\n- [b](b.md)")).toEqual([]);
  });

  it("skips frontmatter and reads CRLF text", () => {
    const text = "---\nname: Index\ndescription: '- [x](x.md)'\n---\r\n## One\r\n- [A](a.md): hook\r\n";
    expect(parse(text).map((e) => [e.section, e.title, e.hook, e.line])).toEqual([["One", "A", "hook", "- [A](a.md): hook"]]);
  });

  it("reads headings with closing hashes and trailing spaces, and an empty ## heading clears the section", () => {
    expect(brief("## One ##  \n- [A](a.md)\n##\n- [B](b.md)\n## Spaced   words \n- [C](c.md)")).toEqual([
      ["One", 1, "A", "docs/a.md", null],
      ["", 2, "B", "docs/b.md", null],
      ["Spaced   words", 3, "C", "docs/c.md", null],
    ]);
  });

  it("handles escapes, brackets and parentheses in titles and destinations", () => {
    const text = "- [A \\[x\\] b](a.md)\n- [With [inner] brackets](b.md)\n- [Paren](c(1).md): ok\n- [Angle](<d e.md>)\n- [Bad %zz](f%zz.md)";
    expect(parse(text).map((e) => [e.title, e.target])).toEqual([["A [x] b", "docs/a.md"], ["With [inner] brackets", "docs/b.md"], ["Paren", "docs/c(1).md"], ["Angle", "docs/d e.md"], ["Bad %zz", "docs/f%zz.md"]]);
  });

  it("trims only leading separators of a hook, and gives null for nothing but separators", () => {
    expect(parse("- [A](a.md) :-—  – x : y  ")[0]?.hook).toBe("x : y");
    expect(parse("- [A](a.md) — ")[0]?.hook).toBeNull();
    expect(parse("- [A](a.md)")[0]?.hook).toBeNull();
    expect(parse("- [A](a.md)text")[0]?.hook).toBe("text");
  });

  it("gives nothing for an empty or link-free note, and lists the same note the same way every time", () => {
    expect(parse("")).toEqual([]);
    expect(parse("just text\n\n## Heading\n")).toEqual([]);
    const text = "## A\n- [x](x.md)\n- [x](x.md): again";
    expect(parse(text)).toEqual(parse(text));
    expect(parse(text).map((e) => e.position)).toEqual([1, 2]);
  });
});

describe("a link destination", () => {
  it("names a note only when it is a relative .md path that stays in the layer", () => {
    expect(resolveHref("a/index.md", "b.md?x=1#y")).toBe("a/b.md");
    expect(resolveHref("a/index.md", "HTTP://x/y.md")).toBeUndefined();
    expect(resolveHref("a/index.md", "//host/x.md")).toBeUndefined();
    expect(resolveHref("a/index.md", "b.MD")).toBeUndefined();
    expect(resolveHref("a/index.md", "b%5Cc.md")).toBeUndefined();
    expect(resolveHref("a/index.md", "")).toBeUndefined();
  });
});

describe("path patterns", () => {
  it("matches * inside a folder, ** across folders and ? for one character", () => {
    expect(matchesAny(["docs/README.md", "docs/topic-*.md"], "docs/topic-a.md")).toBe(true);
    expect(matchesAny(["docs/README.md", "docs/topic-*.md"], "docs/README.md")).toBe(true);
    expect(matchesAny(["docs/topic-*.md"], "docs/sub/topic-a.md")).toBe(false);
    expect(matchesAny(["docs/topic-*.md"], "other/topic-a.md")).toBe(false);
    expect(matchesAny(["a/**/index.md"], "a/index.md")).toBe(true);
    expect(matchesAny(["a/**/index.md"], "a/b/c/index.md")).toBe(true);
    expect(matchesAny(["a/**/index.md"], "ab/index.md")).toBe(false);
    expect(matchesAny(["a/**"], "a/b/c.md")).toBe(true);
    expect(matchesAny(["a/**"], "a")).toBe(false);
    expect(matchesAny(["h?.md"], "h1.md")).toBe(true);
    expect(matchesAny(["h?.md"], "h12.md")).toBe(false);
    expect(matchesAny(["a+b(1).md"], "a+b(1).md")).toBe(true);
    expect(matchesAny(["a.md"], "axmd")).toBe(false);
    expect(matchesAny([], "a.md")).toBe(false);
  });

  it("refuses what is not a pattern", () => {
    for (const bad of ["", "/a.md", "a//b.md", "a/", "./a.md", "a/../b.md", "a\\b.md", "a**.md", "[a].md", "{a,b}.md", "a\u0000.md"]) expect(globProblem(bad)).toEqual(expect.any(String));
    for (const good of ["a.md", "*.md", "**", "a/**/b.md", "docs/topic-*.md", "x y/?.md"]) expect(globProblem(good)).toBeUndefined();
  });
});
