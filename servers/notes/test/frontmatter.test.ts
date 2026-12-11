import { describe, expect, it } from "vitest";

import { splitFrontmatter } from "../src/domain/frontmatter.js";
import { deriveNote, sha256Of } from "../src/domain/note.js";

const roundTrips = (content: string): void => {
  const { head, body } = splitFrontmatter(content);
  expect(head + body).toBe(content);
};

describe("splitting frontmatter", () => {
  it("splits a note with frontmatter into yaml and body", () => {
    const split = splitFrontmatter("---\nname: Boiler\ntype: fact\n---\n# Boiler\n\nText\n");
    expect(split.yaml).toBe("name: Boiler\ntype: fact");
    expect(split.body).toBe("# Boiler\n\nText\n");
  });

  it("finds no frontmatter in a note without it", () => {
    const split = splitFrontmatter("# Just text\n\n---\n\nmore\n");
    expect(split).toEqual({ yaml: undefined, head: "", body: "# Just text\n\n---\n\nmore\n" });
  });

  it("reads CRLF line endings and keeps them in the body", () => {
    const split = splitFrontmatter("---\r\nname: A\r\n---\r\nline one\r\nline two\r\n");
    expect(split.yaml).toBe("name: A");
    expect(split.body).toBe("line one\r\nline two\r\n");
  });

  it("reads a note with no trailing newline, and one that ends at the closing fence", () => {
    expect(splitFrontmatter("---\nname: A\n---\nbody").body).toBe("body");
    expect(splitFrontmatter("---\nname: A\n---")).toMatchObject({ yaml: "name: A", body: "" });
  });

  it("closes at the first fence, so a --- inside the body is body", () => {
    const split = splitFrontmatter("---\nname: A\n---\nabove\n\n---\n\nbelow\n---\n");
    expect(split.yaml).toBe("name: A");
    expect(split.body).toBe("above\n\n---\n\nbelow\n---\n");
  });

  it("reads an empty frontmatter, and does not borrow a later fence for it", () => {
    expect(splitFrontmatter("---\n---\ntext\n")).toMatchObject({ yaml: "", body: "text\n" });
    expect(splitFrontmatter("---\n---\ntext\n---\nmore\n")).toMatchObject({ yaml: "", body: "text\n---\nmore\n" });
  });

  it("treats an opening fence that never closes as no frontmatter", () => {
    expect(splitFrontmatter("---\nname: A\nno end\n").yaml).toBeUndefined();
    expect(splitFrontmatter("--- not a fence\nname: A\n---\n").yaml).toBeUndefined();
  });

  it("does not treat a fence that is not the first line as an opening", () => {
    expect(splitFrontmatter("\n---\nname: A\n---\nx").yaml).toBeUndefined();
  });

  it("ignores a leading byte order mark when looking for frontmatter, and keeps it in the head", () => {
    const split = splitFrontmatter("\uFEFF---\nname: A\n---\nbody\n");
    expect(split).toEqual({ yaml: "name: A", head: "\uFEFF---\nname: A\n---\n", body: "body\n" });
    expect(splitFrontmatter("\uFEFFplain").yaml).toBeUndefined();
    expect(splitFrontmatter("\uFEFF\uFEFF---\nname: A\n---\n").yaml).toBeUndefined();
  });

  it("gives back the exact content from head and body, for every shape", () => {
    const shapes = [
      "",
      "plain",
      "---\n---\n",
      "---\nname: A\n---",
      "---\r\nname: A\r\n---\r\nbody\r\n",
      "---\nname: Ünïcode ✓\n---\n\n\n# ✓\n",
      "---\nname: A\n---\n---\nb\n---\n",
      "---  \nname: A\n---\t\nbody",
      "no fence\n---\nname: A\n---\n",
      "\uFEFF---\r\nname: A\r\n---\r\nbody",
      "\uFEFF",
    ];
    for (const shape of shapes) roundTrips(shape);
  });
});

describe("what is derived from a note", () => {
  const note = (content: string) => deriveNote("topics/boiler.md", content);

  it("takes name, description and type from the frontmatter", () => {
    const d = note("---\nname: Boiler service\ndescription: When it is due\ntype: reference\n---\nBody\n");
    expect(d).toMatchObject({ name: "Boiler service", description: "When it is due", type: "reference", body: "Body\n", stem: "boiler" });
    expect(d.frontmatter).toEqual({ name: "Boiler service", description: "When it is due", type: "reference" });
  });

  it("takes the type from metadata.type when there is no type", () => {
    expect(note("---\nname: A\nmetadata:\n  type: feedback\n---\n").type).toBe("feedback");
    expect(note("---\ntype: user\nmetadata:\n  type: feedback\n---\n").type).toBe("user");
  });

  it("derives from a note that starts with a byte order mark, hashing the mark too", () => {
    const content = "\uFEFF---\nname: Boiler\ntype: fact\n---\nBody\n";
    expect(deriveNote("a.md", content)).toMatchObject({ name: "Boiler", type: "fact", body: "Body\n", sha256: sha256Of(content) });
    expect(sha256Of(content)).not.toBe(sha256Of(content.slice(1)));
  });

  it("gives nulls for a note without frontmatter", () => {
    expect(note("# Title\n")).toMatchObject({ frontmatter: null, name: null, description: null, type: null, body: "# Title\n" });
  });

  it("never fails on frontmatter that does not parse or is not a mapping", () => {
    expect(note("---\nname: [unclosed\n---\nx").frontmatter).toBeNull();
    expect(note("---\n- a\n- b\n---\nx").frontmatter).toBeNull();
    expect(note("---\njust text\n---\nx").frontmatter).toBeNull();
    expect(note("---\nname: A\n---\nx").name).toBe("A");
    expect(note("---\nname: 42\ntype: [a]\n---\nx")).toMatchObject({ name: null, type: null });
  });

  it("drops a frontmatter jsonb cannot hold", () => {
    expect(note('---\nname: "a\\0b"\n---\nx').frontmatter).toBeNull();
  });

  it("hashes the bytes of the whole content", () => {
    expect(note("abc").sha256).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Of("é")).toBe(sha256Of(Buffer.from("é", "utf8").toString("utf8")));
    expect(sha256Of("a\r\n")).not.toBe(sha256Of("a\n"));
  });
});
