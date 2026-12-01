/**
 * Text from a file's bytes, for grep and for an agent to read.
 *
 * Formats: PDF (unpdf), OOXML (docx, xlsx, pptx) and ODF (odt, ods, odp) read straight out of their zip
 * (fflate) with a small tolerant XML scanner, SVG, HTML (html-to-text) and plain text. The kind comes from
 * the MIME type, then from the name's extension, then from the bytes themselves; a file whose type says
 * nothing (octet-stream, a mislabelled upload) is still read when its bytes are a PDF, an Office or
 * OpenDocument zip, or text.
 *
 * Safety: archives are opened with a filter that admits only the parts the format needs, refuses a part
 * whose declared size is over {@link MAX_PART_BYTES}, and refuses an archive with more than
 * {@link MAX_ARCHIVE_ENTRIES} entries. The returned text is cut at {@link MAX_TEXT_BYTES}.
 */
import { unzipSync } from "fflate";
import { convert } from "html-to-text";
import { extractText as extractPdfText, getDocumentProxy } from "unpdf";

export type ExtractHint = {
  readonly mimeType: string;
  readonly name: string;
};

/** A zip part whose declared uncompressed size is over this is skipped, never inflated. */
export const MAX_PART_BYTES = 64 * 1024 * 1024;
/** An archive with more entries than this is refused. */
export const MAX_ARCHIVE_ENTRIES = 10_000;
/** The declared sizes of all the parts read from one archive may not add up to more than this. */
export const MAX_UNZIPPED_BYTES = 256 * 1024 * 1024;
/** The returned text is cut to this many bytes of UTF-8. */
export const MAX_TEXT_BYTES = 32 * 1024 * 1024;
/** How much of an unlabelled file is looked at to decide whether it is text. */
export const SNIFF_BYTES = 8 * 1024;

/** The file's text, or null when it has none this extractor can read (an image, an archive). Never throws for a damaged file: null. */
export const extractText = async (bytes: Uint8Array, hint: ExtractHint): Promise<string | null> => {
  try {
    const text = await extractKind(bytes, hint);
    if (text === null || text.trim() === "") return null;
    return capText(text);
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------------------------------------
// What a file is

type Kind = "pdf" | "docx" | "xlsx" | "pptx" | "odf" | "svg" | "html" | "text";

const MIME_KINDS: ReadonlyArray<readonly [string, Kind]> = [
  ["application/pdf", "pdf"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml", "docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml", "xlsx"],
  ["application/vnd.openxmlformats-officedocument.presentationml", "pptx"],
  ["application/vnd.oasis.opendocument.", "odf"],
  ["image/svg+xml", "svg"],
  ["text/html", "html"],
  ["application/xhtml+xml", "html"],
];

const EXT_KINDS: Readonly<Record<string, Kind>> = {
  pdf: "pdf",
  docx: "docx",
  docm: "docx",
  dotx: "docx",
  xlsx: "xlsx",
  xlsm: "xlsx",
  xltx: "xlsx",
  pptx: "pptx",
  pptm: "pptx",
  ppsx: "pptx",
  potx: "pptx",
  odt: "odf",
  ods: "odf",
  odp: "odf",
  ott: "odf",
  ots: "odf",
  otp: "odf",
  svg: "svg",
  html: "html",
  htm: "html",
  xhtml: "html",
};

const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  "txt", "text", "md", "markdown", "rst", "adoc", "org", "log", "csv", "tsv", "json", "jsonl", "ndjson", "json5",
  "xml", "xsl", "xslt", "rss", "atom", "yaml", "yml", "toml", "ini", "cfg", "conf", "properties", "env",
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "css", "scss", "sass", "less", "sh", "bash", "zsh", "fish",
  "ps1", "bat", "py", "rb", "pl", "php", "java", "kt", "kts", "scala", "go", "rs", "c", "h", "cc", "cpp", "hpp",
  "cs", "swift", "m", "lua", "r", "sql", "graphql", "gql", "proto", "tex", "bib", "srt", "vtt", "ics", "vcf", "diff",
  "patch", "gradle", "dockerfile", "makefile", "tf", "vue", "svelte", "dart", "ex", "exs", "erl", "hs", "clj",
]);

const TEXT_MIMES: ReadonlySet<string> = new Set([
  "application/json",
  "application/ld+json",
  "application/x-ndjson",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "application/typescript",
  "application/x-typescript",
  "application/x-sh",
  "application/x-shellscript",
  "application/x-csh",
  "application/x-python",
  "application/x-perl",
  "application/x-ruby",
  "application/x-httpd-php",
  "application/sql",
  "application/graphql",
  "application/x-tex",
  "application/x-latex",
  "application/x-subrip",
  "application/rtf",
  "application/x-ndjson",
]);

const extensionOf = (name: string): string => {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  // A name that is only an extension ("Makefile", ".env") counts as the extension.
  return (dot < 0 ? base : base.slice(dot + 1)).toLowerCase();
};

const bareMime = (mime: string): string => mime.split(";")[0]!.trim().toLowerCase();

const isTextMime = (mime: string): boolean =>
  mime.startsWith("text/") || TEXT_MIMES.has(mime) || mime.endsWith("+json") || mime.endsWith("+xml");

const isMediaMime = (mime: string): boolean =>
  (mime.startsWith("image/") && mime !== "image/svg+xml") || mime.startsWith("audio/") || mime.startsWith("video/");

const kindFromHint = (hint: ExtractHint): Kind | null => {
  const mime = bareMime(hint.mimeType);
  for (const [prefix, kind] of MIME_KINDS) if (mime.startsWith(prefix)) return kind;
  const ext = extensionOf(hint.name);
  const byExt = EXT_KINDS[ext];
  if (byExt !== undefined) return byExt;
  if (isTextMime(mime) || TEXT_EXTENSIONS.has(ext)) return "text";
  return null;
};

const startsWith = (bytes: Uint8Array, magic: readonly number[]): boolean =>
  bytes.length >= magic.length && magic.every((b, i) => bytes[i] === b);

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]; // PK\3\4

const extractKind = async (bytes: Uint8Array, hint: ExtractHint): Promise<string | null> => {
  if (isMediaMime(bareMime(hint.mimeType))) return null;
  const kind = kindFromHint(hint) ?? (await sniffKind(bytes));
  if (kind === "text") return plainText(bytes);
  const text = await extractStructured(bytes, kind);
  return text === null ? null : text.trimEnd();
};

const extractStructured = async (bytes: Uint8Array, kind: Kind | null): Promise<string | null> => {
  switch (kind) {
    case "pdf":
      return await pdfText(bytes);
    case "docx":
      return docxText(bytes);
    case "xlsx":
      return xlsxText(bytes);
    case "pptx":
      return pptxText(bytes);
    case "odf":
      return odfFileText(bytes);
    case "svg":
      return svgText(decodeBytes(bytes));
    case "html":
      return htmlText(decodeBytes(bytes));
    case "text":
    case null:
      return null;
  }
};

/** Kind of a file whose type says nothing: by its first bytes, a zip's parts, then whether it reads as text. */
const sniffKind = async (bytes: Uint8Array): Promise<Kind | null> => {
  if (startsWith(bytes, PDF_MAGIC)) return "pdf";
  if (startsWith(bytes, ZIP_MAGIC)) {
    const names = new Set(Object.keys(unzip(bytes, () => false, true)));
    if (names.has("word/document.xml")) return "docx";
    if (names.has("xl/workbook.xml")) return "xlsx";
    if (names.has("ppt/presentation.xml")) return "pptx";
    if (names.has("content.xml") && names.has("META-INF/manifest.xml")) return "odf";
    return null;
  }
  return looksLikeText(bytes) ? "text" : null;
};

// ---------------------------------------------------------------------------------------------------------
// Plain text

const hasUtf16Bom = (bytes: Uint8Array): "utf-16le" | "utf-16be" | null =>
  startsWith(bytes, [0xff, 0xfe]) ? "utf-16le" : startsWith(bytes, [0xfe, 0xff]) ? "utf-16be" : null;

/** A NUL byte in the head means binary, unless the file is UTF-16 with a BOM. */
const hasNul = (bytes: Uint8Array): boolean => {
  if (hasUtf16Bom(bytes) !== null) return false;
  const end = Math.min(bytes.length, SNIFF_BYTES);
  for (let i = 0; i < end; i++) if (bytes[i] === 0) return true;
  return false;
};

/** First 8 KB has no NUL and is valid UTF-8 (a character cut by the 8 KB edge is fine), or the file is UTF-16 with a BOM. */
const looksLikeText = (bytes: Uint8Array): boolean => {
  if (hasUtf16Bom(bytes) !== null) return true;
  if (hasNul(bytes)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, SNIFF_BYTES), { stream: true });
    return true;
  } catch {
    return false;
  }
};

/** UTF-8 (BOM stripped) or UTF-16 with a BOM; an invalid sequence becomes U+FFFD. Reads at most the cap's worth of bytes. */
const decodeBytes = (bytes: Uint8Array): string => {
  const utf16 = hasUtf16Bom(bytes);
  const slice = bytes.length > MAX_TEXT_BYTES + 4 ? bytes.subarray(0, MAX_TEXT_BYTES + 4) : bytes;
  return new TextDecoder(utf16 ?? "utf-8").decode(slice);
};

const plainText = (bytes: Uint8Array): string | null => (hasNul(bytes) ? null : decodeBytes(bytes));

/** Cut to the cap by bytes of UTF-8, never in the middle of a character. */
const capText = (text: string): string => {
  if (text.length * 3 <= MAX_TEXT_BYTES) return text;
  const encoded = Buffer.from(text, "utf8");
  if (encoded.length <= MAX_TEXT_BYTES) return text;
  const cut = encoded.subarray(0, MAX_TEXT_BYTES).toString("utf8");
  return cut.endsWith("�") ? cut.slice(0, -1) : cut;
};

// ---------------------------------------------------------------------------------------------------------
// PDF

const pdfText = async (bytes: Uint8Array): Promise<string | null> => {
  // PDF.js takes ownership of the buffer it is given, and the caller's bytes are not ours to spend.
  const pdf = await getDocumentProxy(new Uint8Array(bytes), { maxImageSize: 16_777_216 });
  try {
    const { text } = await extractPdfText(pdf, { mergePages: false });
    const pages = Array.isArray(text) ? text : [text];
    return pages.map((page) => page.trimEnd()).join("\n\f\n");
  } finally {
    await pdf.loadingTask.destroy().catch(() => undefined);
  }
};

// ---------------------------------------------------------------------------------------------------------
// Zip

/**
 * The parts `want` admits, by name. Throws for an archive with too many entries or too much declared data,
 * and for a damaged one. A part declared larger than {@link MAX_PART_BYTES} is skipped, not inflated.
 * `namesOnly` lists every entry name (as empty parts) without inflating anything.
 */
const unzip = (bytes: Uint8Array, want: (name: string) => boolean, namesOnly = false): Record<string, Uint8Array> => {
  let entries = 0;
  let admitted = 0;
  const names: Record<string, Uint8Array> = {};
  const parts = unzipSync(bytes, {
    filter: (file) => {
      if (++entries > MAX_ARCHIVE_ENTRIES) throw new Error("archive has too many entries");
      if (namesOnly) {
        names[file.name] = new Uint8Array(0);
        return false;
      }
      if (file.originalSize > MAX_PART_BYTES || !want(file.name)) return false;
      admitted += file.originalSize;
      if (admitted > MAX_UNZIPPED_BYTES) throw new Error("archive declares too much data");
      return true;
    },
  });
  return namesOnly ? names : parts;
};

const partText = (parts: Record<string, Uint8Array>, name: string): string | null => {
  const part = parts[name];
  return part === undefined ? null : decodeBytes(part);
};

const numericOrder = (a: string, b: string): number => numberIn(a) - numberIn(b) || (a < b ? -1 : a > b ? 1 : 0);
const numberIn = (name: string): number => Number(/(\d+)\.xml$/.exec(name)?.[1] ?? 0);

// ---------------------------------------------------------------------------------------------------------
// XML scanner: tolerant, no tree, no DTD, entities decoded by hand

type Scan = {
  open?: (name: string, attrs: string, selfClosing: boolean) => void;
  close?: (name: string) => void;
  /** Text between tags, entities already decoded. */
  text?: (text: string) => void;
};

const ENTITY = /&(?:#[xX]([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos));/g;
const NAMED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** `&amp; &lt; &gt; &quot; &apos; &#NN; &#xNN;`; anything else is left as it is. */
export const decodeXmlEntities = (text: string): string =>
  text.includes("&")
    ? text.replace(ENTITY, (whole, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
        if (named !== undefined) return NAMED[named] ?? whole;
        const code = hex !== undefined ? parseInt(hex, 16) : parseInt(dec ?? "", 10);
        return Number.isInteger(code) && code >= 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
          ? String.fromCodePoint(code)
          : whole;
      })
    : text;

/** A search for `needle` from a position that never goes back; a miss or a hit is remembered, so a run of stray `<` never rescans. */
const finder = (xml: string, needle: string): ((from: number) => number) => {
  let asked = -1;
  let found = -2;
  return (from) => {
    if (found !== -2 && from >= asked && (found === -1 || found >= from)) return found;
    asked = from;
    found = xml.indexOf(needle, from);
    return found;
  };
};

const TAG_NAME = /[^\s/<>"'!?][^\s/<>"']*/y;

/**
 * A start or end tag at `at` (a `<`): the end of the tag, with its name and attribute text, or null when
 * it is none. Quoted attribute values hide a `>`; nothing, quotes included, runs past a `<`, so a failed
 * attempt costs no more than the text up to the next `<`, which the caller consumes next.
 */
const tagAt = (xml: string, at: number): { readonly end: number; readonly closing: boolean; readonly name: string; readonly attrs: string } | null => {
  let i = at + 1;
  const closing = xml.charCodeAt(i) === 47;
  if (closing) i++;
  TAG_NAME.lastIndex = i;
  const m = TAG_NAME.exec(xml);
  if (m === null) return null;
  const name = m[0];
  i += name.length;
  const attrsFrom = i;
  let quote = 0;
  for (; i < xml.length; i++) {
    const c = xml.charCodeAt(i);
    if (c === 60) return null;
    if (quote !== 0) {
      if (c === quote) quote = 0;
    } else if (c === 34 || c === 39) quote = c;
    else if (c === 62) return { end: i + 1, closing, name, attrs: xml.slice(attrsFrom, i) };
  }
  return null;
};

const scan = (xml: string, on: Scan): void => {
  const commentEnd = finder(xml, "-->");
  const cdataEnd = finder(xml, "]]>");
  const piEnd = finder(xml, "?>");
  const bangEnd = finder(xml, ">");
  let i = 0;
  while (i < xml.length) {
    if (xml.charCodeAt(i) !== 60) {
      const next = xml.indexOf("<", i);
      const stop = next === -1 ? xml.length : next;
      on.text?.(decodeXmlEntities(xml.slice(i, stop)));
      i = stop;
      continue;
    }
    if (xml.startsWith("<!--", i)) {
      const end = commentEnd(i + 4);
      if (end !== -1) {
        i = end + 3;
        continue;
      }
    }
    if (xml.startsWith("<![CDATA[", i)) {
      const end = cdataEnd(i + 9);
      if (end !== -1) {
        on.text?.(xml.slice(i + 9, end));
        i = end + 3;
        continue;
      }
    }
    if (xml.charCodeAt(i + 1) === 63) {
      const end = piEnd(i + 2);
      if (end !== -1) {
        i = end + 2;
        continue;
      }
    }
    if (xml.charCodeAt(i + 1) === 33) {
      const end = bangEnd(i + 2);
      if (end !== -1) {
        i = end + 1;
        continue;
      }
    }
    const tag = tagAt(xml, i);
    if (tag === null) {
      i++;
      continue;
    }
    if (tag.closing) on.close?.(tag.name);
    else {
      const selfClosing = tag.attrs.endsWith("/");
      on.open?.(tag.name, tag.attrs, selfClosing);
      if (selfClosing) on.close?.(tag.name);
    }
    i = tag.end;
  }
};

const ATTR = /([^\s=/"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const attributes = (attrs: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of attrs.matchAll(ATTR)) out[m[1]!] = decodeXmlEntities(m[2] ?? m[3] ?? "");
  return out;
};

const collapseBlankLines = (text: string): string => text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");

// ---------------------------------------------------------------------------------------------------------
// OOXML

type Runs = {
  /** The element holding text: `w:t`, `a:t`. */
  readonly text: string;
  /** A paragraph; its end is a line break. */
  readonly paragraph: string;
  readonly breaks: ReadonlySet<string>;
  readonly tabs: ReadonlySet<string>;
  /** Elements whose subtree is not text of the document (tab stop lists, the fallback of an alternate). */
  readonly skip: ReadonlySet<string>;
};

const WORD: Runs = {
  text: "w:t",
  paragraph: "w:p",
  breaks: new Set(["w:br", "w:cr"]),
  tabs: new Set(["w:tab"]),
  skip: new Set(["w:tabs", "mc:Fallback"]),
};

const DRAWING: Runs = {
  text: "a:t",
  paragraph: "a:p",
  breaks: new Set(["a:br"]),
  tabs: new Set(),
  skip: new Set(["mc:Fallback"]),
};

/** The text of a WordprocessingML or DrawingML part: runs in order, a paragraph per line. */
const runsText = (xml: string, runs: Runs): string => {
  let out = "";
  let inText = false;
  let skipped = 0;
  scan(xml, {
    open: (name) => {
      if (runs.skip.has(name)) skipped++;
      else if (skipped === 0) {
        if (name === runs.text) inText = true;
        else if (runs.breaks.has(name)) out += "\n";
        else if (runs.tabs.has(name)) out += "\t";
      }
    },
    close: (name) => {
      if (runs.skip.has(name)) {
        if (skipped > 0) skipped--;
      } else if (skipped === 0) {
        if (name === runs.text) inText = false;
        else if (name === runs.paragraph) out += "\n";
      }
    },
    text: (text) => {
      if (inText && skipped === 0) out += text;
    },
  });
  return out;
};

const docxText = (bytes: Uint8Array): string | null => {
  const parts = unzip(bytes, (name) => /^word\/(document|footnotes|endnotes|header\d*|footer\d*)\.xml$/.test(name));
  const main = partText(parts, "word/document.xml");
  if (main === null) return null;
  const side = Object.keys(parts)
    .filter((name) => name !== "word/document.xml")
    .sort((a, b) => sideRank(a) - sideRank(b) || numericOrder(a, b));
  const texts = [main, ...side.map((name) => partText(parts, name) ?? "")].map((xml) => runsText(xml, WORD));
  return collapseBlankLines(texts.join(""));
};

/** Footnotes and endnotes after the body, then headers, then footers. */
const sideRank = (name: string): number =>
  name.includes("footnotes") ? 0 : name.includes("endnotes") ? 1 : name.includes("header") ? 2 : 3;

const pptxText = (bytes: Uint8Array): string | null => {
  const parts = unzip(bytes, (name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  const slides = Object.keys(parts).sort(numericOrder);
  if (slides.length === 0) return null;
  return collapseBlankLines(
    slides
      .map((name) => `# Slide ${numberIn(name)}\n${runsText(partText(parts, name) ?? "", DRAWING)}`.trimEnd())
      .join("\n"),
  );
};

/** "AB12" is column 27, zero based; null for anything that is not a cell reference. */
const columnOf = (ref: string | undefined): number | null => {
  const letters = /^([A-Za-z]+)\d*$/.exec(ref ?? "")?.[1];
  if (letters === undefined || letters.length > 3) return null;
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};

const MAX_COLUMNS = 16_384;

const sharedStrings = (xml: string): string[] => {
  const list: string[] = [];
  let current: string | null = null;
  let inText = false;
  let phonetic = 0;
  scan(xml, {
    open: (name) => {
      if (name === "si") current = "";
      else if (name === "rPh") phonetic++;
      else if (name === "t") inText = phonetic === 0 && current !== null;
    },
    close: (name) => {
      if (name === "si") {
        if (current !== null) list.push(current);
        current = null;
      } else if (name === "rPh") phonetic = Math.max(0, phonetic - 1);
      else if (name === "t") inText = false;
    },
    text: (text) => {
      if (inText && current !== null) current += text;
    },
  });
  return list;
};

const cellSafe = (value: string): string => value.replace(/[\t\r\n]+/g, " ");

/** One line per row, cells tab-separated and kept in their columns; empty rows are left out. */
const sheetRows = (xml: string, shared: readonly string[]): string => {
  const lines: string[] = [];
  let cells: string[] | null = null;
  let column = 0;
  let type = "";
  let inValue = false;
  let inInline = false;
  let inInlineText = false;
  let value = "";
  let inCell = false;
  const finishCell = () => {
    if (!inCell) return;
    inCell = false;
    let text: string;
    switch (type) {
      case "s":
        text = shared[Number(value.trim())] ?? "";
        break;
      case "b":
        text = value.trim() === "1" ? "TRUE" : value.trim() === "0" ? "FALSE" : value;
        break;
      default:
        text = value;
    }
    if (cells !== null && text !== "") {
      while (cells.length < column) cells.push("");
      cells[column] = cellSafe(text);
    }
  };
  scan(xml, {
    open: (name, attrs) => {
      if (name === "row") cells = [];
      else if (name === "c" && cells !== null) {
        const a = attributes(attrs);
        const col = columnOf(a["r"]);
        column = col !== null && col < MAX_COLUMNS ? col : cells.length;
        type = a["t"] ?? "n";
        value = "";
        inCell = true;
      } else if (inCell && name === "v") inValue = true;
      else if (inCell && name === "is") inInline = true;
      else if (inCell && inInline && name === "t") inInlineText = true;
    },
    close: (name) => {
      if (name === "v") inValue = false;
      else if (name === "t") inInlineText = false;
      else if (name === "is") inInline = false;
      else if (name === "c") finishCell();
      else if (name === "row" && cells !== null) {
        while (cells.length > 0 && cells[cells.length - 1] === "") cells.pop();
        if (cells.length > 0) lines.push(cells.join("\t"));
        cells = null;
      }
    },
    text: (text) => {
      if (inCell && (inValue || inInlineText)) value += text;
    },
  });
  return lines.join("\n");
};

/** A relationship target ("worksheets/sheet1.xml", "/xl/worksheets/sheet1.xml") as a path in the zip. */
const resolveTarget = (base: string, target: string): string => {
  const parts = (target.startsWith("/") ? target.slice(1) : `${base}/${target}`).split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "..") out.pop();
    else if (part !== "." && part !== "") out.push(part);
  }
  return out.join("/");
};

const xlsxText = (bytes: Uint8Array): string | null => {
  const parts = unzip(
    bytes,
    (name) =>
      name === "xl/workbook.xml" ||
      name === "xl/_rels/workbook.xml.rels" ||
      name === "xl/sharedStrings.xml" ||
      /^xl\/worksheets\/[^/]+\.xml$/.test(name),
  );
  const workbook = partText(parts, "xl/workbook.xml");
  if (workbook === null) return null;

  const sheets: Array<{ name: string; rid: string | undefined }> = [];
  scan(workbook, {
    open: (tag, attrs) => {
      if (tag !== "sheet") return;
      const a = attributes(attrs);
      sheets.push({ name: a["name"] ?? `Sheet${sheets.length + 1}`, rid: a["r:id"] });
    },
  });

  const targets = new Map<string, string>();
  const rels = partText(parts, "xl/_rels/workbook.xml.rels");
  if (rels !== null) {
    scan(rels, {
      open: (tag, attrs) => {
        if (tag !== "Relationship") return;
        const a = attributes(attrs);
        if (a["Id"] !== undefined && a["Target"] !== undefined) targets.set(a["Id"], resolveTarget("xl", a["Target"]));
      },
    });
  }

  const sharedXml = partText(parts, "xl/sharedStrings.xml");
  const shared = sharedXml === null ? [] : sharedStrings(sharedXml);

  const out: string[] = [];
  sheets.forEach((sheet, index) => {
    const path = (sheet.rid !== undefined ? targets.get(sheet.rid) : undefined) ?? `xl/worksheets/sheet${index + 1}.xml`;
    const xml = partText(parts, path);
    if (xml === null) return;
    out.push(`# ${cellSafe(sheet.name)}`);
    const rows = sheetRows(xml, shared);
    if (rows !== "") out.push(rows);
  });
  return out.length === 0 ? null : out.join("\n");
};

// ---------------------------------------------------------------------------------------------------------
// ODF

/** An ODF text, spreadsheet or presentation: `text:p` and `text:h` are lines, a table row is a line of tab-separated cells. */
const odfContentText = (xml: string): string => {
  let out = "";
  let cellText = "";
  let row: string[] = [];
  let paragraphs = 0;
  let cellDepth = 0;
  let spreadsheet = false;
  let slides = 0;
  const emit = (s: string) => {
    if (cellDepth > 0) cellText += s;
    else out += s;
  };
  scan(xml, {
    open: (name, attrs) => {
      switch (name) {
        case "office:spreadsheet":
          spreadsheet = true;
          break;
        case "text:p":
        case "text:h":
          paragraphs++;
          break;
        case "text:tab":
          emit("\t");
          break;
        case "text:line-break":
          emit("\n");
          break;
        case "text:s": {
          const count = Number(attributes(attrs)["text:c"] ?? "1");
          emit(" ".repeat(Number.isInteger(count) && count > 0 ? Math.min(count, 1024) : 1));
          break;
        }
        case "table:table":
          if (spreadsheet && cellDepth === 0) out += `# ${cellSafe(attributes(attrs)["table:name"] ?? "")}\n`;
          break;
        case "table:table-row":
          if (cellDepth === 0) row = [];
          break;
        case "table:table-cell":
        case "table:covered-table-cell":
          if (cellDepth++ === 0) cellText = "";
          break;
        case "draw:page":
          out += `# Slide ${++slides}\n`;
          break;
      }
    },
    close: (name) => {
      switch (name) {
        case "text:p":
        case "text:h":
          if (paragraphs > 0) paragraphs--;
          emit("\n");
          break;
        case "table:table-cell":
        case "table:covered-table-cell":
          if (cellDepth > 0 && --cellDepth === 0) row.push(cellSafe(cellText.trim()));
          break;
        case "table:table-row":
          if (cellDepth === 0) {
            while (row.length > 0 && row[row.length - 1] === "") row.pop();
            if (row.length > 0) out += `${row.join("\t")}\n`;
            row = [];
          }
          break;
      }
    },
    text: (text) => {
      if (paragraphs > 0) emit(text);
    },
  });
  return collapseBlankLines(out);
};

const odfFileText = (bytes: Uint8Array): string | null => {
  const parts = unzip(bytes, (name) => name === "content.xml");
  const content = partText(parts, "content.xml");
  return content === null ? null : odfContentText(content);
};

// ---------------------------------------------------------------------------------------------------------
// SVG and HTML

const SVG_TEXT = new Set(["text", "title", "desc"]);

const localName = (name: string): string => name.slice(name.indexOf(":") + 1);

/** The text of `<text>`, `<tspan>`, `<title>` and `<desc>`, one line per element; a `tspan` placed on a new line starts one. */
const svgText = (xml: string): string => {
  const lines: string[] = [];
  let line = "";
  let depth = 0;
  const flush = () => {
    const text = line.replace(/\s+/g, " ").trim();
    if (text !== "") lines.push(text);
    line = "";
  };
  scan(xml, {
    open: (raw, attrs) => {
      const name = localName(raw);
      if (SVG_TEXT.has(name)) {
        if (depth === 0) flush();
        depth++;
      } else if (name === "tspan") {
        if (depth > 0 && /\s(?:x|dy)\s*=/.test(` ${attrs}`)) flush();
        depth++;
      }
    },
    close: (raw) => {
      const name = localName(raw);
      if (SVG_TEXT.has(name) || name === "tspan") {
        if (depth > 0) depth--;
        if (depth === 0) flush();
      }
    },
    text: (text) => {
      if (depth > 0) line += text;
    },
  });
  flush();
  return lines.join("\n");
};

const HTML_OPTIONS = {
  wordwrap: false as const,
  selectors: [
    { selector: "script", format: "skip" },
    { selector: "style", format: "skip" },
    ...["h1", "h2", "h3", "h4", "h5", "h6"].map((selector) => ({ selector, options: { uppercase: false } })),
    { selector: "a", options: { hideLinkHrefIfSameAsText: true } },
  ],
};

const htmlText = (html: string): string => convert(html, HTML_OPTIONS);
