/** A generated store of notes in every shape the server must keep byte for byte. Deterministic: the same count gives the same files. */
export type SampleFile = { readonly path: string; readonly content: string };

const pad = (n: number): string => String(n).padStart(4, "0");

const link = (n: number, count: number): string => {
  // Some by name, some by file stem, some that name nothing.
  if (n % 3 === 0) return `[[Topic ${pad((n * 7) % count)}]]`;
  if (n % 3 === 1) return `[[note-${pad((n * 11) % count)}|shown ${n}]]`;
  return `[[missing-${pad(n)}]]`;
};

export const sampleStore = (count: number): readonly SampleFile[] => {
  const files: SampleFile[] = [];
  for (let n = 0; n < count; n += 1) {
    const path = `area-${n % 7}/${n % 25 === 0 ? "index" : `note-${pad(n)}`}${n % 25 === 0 ? `-${pad(n)}` : ""}.md`;
    const name = `Topic ${pad(n)}`;
    const body = `# ${name}\n\nSee ${link(n, count)} and ${link(n + 1, count)}.\nA line about the boiler, heating and number ${n}.\n`;
    let content: string;
    switch (n % 10) {
      case 0:
        content = `---\nname: ${name}\ndescription: Note number ${n}, about heating\ntype: reference\n---\n${body}`;
        break;
      case 1:
        content = `---\nname: ${name}\nmetadata:\n  type: feedback\n  tags: [a, b]\n---\n${body}`;
        break;
      case 2:
        content = body;
        break;
      case 3:
        content = `---\r\nname: ${name}\r\ntype: user\r\n---\r\n${body.replaceAll("\n", "\r\n")}`;
        break;
      case 4:
        content = `---\nname: ${name}\n---\n${body.trimEnd()}`;
        break;
      case 5:
        content = `---\nname: ${name}\ntype: project\n---\n${body}\n---\n\nnot frontmatter: a rule above\n---\n`;
        break;
      case 6:
        content = `---\n---\n${body}`;
        break;
      case 7:
        content = `---\nname: [unclosed\ntype: broken: yaml: here\n---\n${body}`;
        break;
      case 8:
        content = `---\nname: "${name} ăîșțâ 日本語 😀"\ndescription: "café, café and naïve"\n---\n${body}Ünïcödé: ăîșțâ, 日本語, 😀, é.\n`;
        break;
      default:
        content = `---\nname: ${name}\ntype: fact\nextra:\n  list:\n    - one\n    - "two: 2"\n  nested: { a: 1, b: [x, y] }\n---\n\n\n${body}   trailing spaces   \n\n`;
    }
    files.push({ path, content });
  }
  return files;
};
