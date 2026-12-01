import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";

import {
  decodeXmlEntities,
  extractText,
  MAX_ARCHIVE_ENTRIES,
  MAX_PART_BYTES,
  MAX_TEXT_BYTES,
} from "../../../src/drive/replica/extract.js";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const ODT = "application/vnd.oasis.opendocument.text";
const ODS = "application/vnd.oasis.opendocument.spreadsheet";
const ODP = "application/vnd.oasis.opendocument.presentation";

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

const zip = (files: Record<string, string>): Uint8Array =>
  zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])));

const docx = (body: string, extra: Record<string, string> = {}): Uint8Array =>
  zip({
    "[Content_Types].xml": `${XML}<Types/>`,
    "word/document.xml": `${XML}<w:document xmlns:w="w"><w:body>${body}</w:body></w:document>`,
    ...extra,
  });

const para = (...runs: string[]): string => `<w:p>${runs.map((r) => `<w:r><w:t>${r}</w:t></w:r>`).join("")}</w:p>`;

describe("docx", () => {
  it("reads paragraphs, tabs, breaks and entities, and ignores tab stops", async () => {
    const body =
      '<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>' +
      '<w:r><w:t xml:space="preserve">Hello </w:t></w:r><w:r><w:t>world &amp; co</w:t></w:r></w:p>' +
      "<w:p><w:r><w:t>left</w:t><w:tab/><w:t>right</w:t><w:br/><w:t>next line</w:t></w:r></w:p>" +
      "<w:p><w:r><w:delText>deleted</w:delText></w:r></w:p>";
    const text = await extractText(docx(body), { mimeType: DOCX, name: "letter.docx" });
    expect(text).toBe("Hello world & co\nleft\tright\nnext line");
  });

  it("adds footnotes, headers and footers after the body", async () => {
    const bytes = docx(para("Body text"), {
      "word/header1.xml": `<w:hdr>${para("Page header")}</w:hdr>`,
      "word/footer1.xml": `<w:ftr>${para("Page footer")}</w:ftr>`,
      "word/footnotes.xml": `<w:footnotes>${para("A footnote")}</w:footnotes>`,
    });
    const text = await extractText(bytes, { mimeType: DOCX, name: "a.docx" });
    expect(text?.split("\n")).toEqual(["Body text", "A footnote", "Page header", "Page footer"]);
  });

  it("is null when the document part is missing", async () => {
    const bytes = zip({ "word/styles.xml": "<w:styles/>" });
    expect(await extractText(bytes, { mimeType: DOCX, name: "a.docx" })).toBeNull();
  });
});

describe("xlsx", () => {
  const workbook =
    `${XML}<workbook xmlns:r="r"><sheets>` +
    '<sheet name="Budget &amp; Plan" sheetId="1" r:id="rId1"/>' +
    '<sheet name="Notes" sheetId="2" r:id="rId2"/></sheets></workbook>';
  const rels =
    `${XML}<Relationships>` +
    '<Relationship Id="rId1" Type="t" Target="worksheets/sheet2.xml"/>' +
    '<Relationship Id="rId2" Type="t" Target="/xl/worksheets/sheet1.xml"/></Relationships>';
  const shared =
    `${XML}<sst><si><t>Item</t></si><si><r><t>Rich </t></r><r><t>text</t></r></si>` +
    '<si><t>Phonetic</t><rPh sb="0" eb="1"><t>ignored</t></rPh></si></sst>';
  // sheet2.xml is the first sheet in the workbook: the rels decide, not the file name.
  const first =
    `${XML}<worksheet><sheetData>` +
    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>' +
    '<row r="2"><c r="A2" t="inlineStr"><is><t>Inline</t></is></c><c r="C2"><v>42.5</v></c></row>' +
    '<row r="3"/>' +
    '<row r="4"><c r="B4" t="str"><v>a &lt; b</v></c><c r="C4" t="b"><v>1</v></c></row>' +
    "</sheetData></worksheet>";
  const second = `${XML}<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Only note</t></is></c></row></sheetData></worksheet>`;

  it("reads sheets in workbook order with shared, inline and formula strings", async () => {
    const bytes = zip({
      "xl/workbook.xml": workbook,
      "xl/_rels/workbook.xml.rels": rels,
      "xl/sharedStrings.xml": shared,
      "xl/worksheets/sheet2.xml": first,
      "xl/worksheets/sheet1.xml": second,
    });
    const text = await extractText(bytes, { mimeType: XLSX, name: "budget.xlsx" });
    expect(text).toBe(
      ["# Budget & Plan", "Item\tRich text\tPhonetic", "Inline\t\t42.5", "\ta < b\tTRUE", "# Notes", "Only note"].join("\n"),
    );
  });

  it("falls back to sheetN.xml in order when there are no relationships", async () => {
    const bytes = zip({
      "xl/workbook.xml": `${XML}<workbook><sheets><sheet name="One" sheetId="1"/></sheets></workbook>`,
      "xl/worksheets/sheet1.xml": second,
    });
    expect(await extractText(bytes, { mimeType: XLSX, name: "a.xlsx" })).toBe("# One\nOnly note");
  });
});

describe("pptx", () => {
  const slide = (...paragraphs: string[]): string =>
    `${XML}<p:sld><p:cSld><p:spTree><p:sp><p:txBody>${paragraphs
      .map((p) => `<a:p><a:r><a:t>${p}</a:t></a:r></a:p>`)
      .join("")}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;

  it("reads slides in numeric order, not name order", async () => {
    const bytes = zip({
      "ppt/slides/slide10.xml": slide("Ten"),
      "ppt/slides/slide2.xml": slide("Two", "Second line"),
      "ppt/slides/slide1.xml": slide("One"),
    });
    const text = await extractText(bytes, { mimeType: PPTX, name: "deck.pptx" });
    expect(text).toBe("# Slide 1\nOne\n# Slide 2\nTwo\nSecond line\n# Slide 10\nTen");
  });
});

describe("OpenDocument", () => {
  const content = (body: string): string =>
    `${XML}<office:document-content xmlns:office="o" xmlns:text="t" xmlns:table="tb"><office:body>${body}</office:body></office:document-content>`;

  it("reads odt headings, paragraphs, tabs, spaces and line breaks", async () => {
    const bytes = zip({
      mimetype: ODT,
      "content.xml": content(
        "<office:text>" +
          '<text:h text:outline-level="1">Title</text:h>' +
          '<text:p>One<text:tab/>two<text:s text:c="3"/>three<text:line-break/>four <text:span>&amp; five</text:span></text:p>' +
          "<text:p/>" +
          "</office:text>",
      ),
    });
    const text = await extractText(bytes, { mimeType: ODT, name: "a.odt" });
    expect(text).toBe("Title\nOne\ttwo   three\nfour & five");
  });

  it("reads ods tables as tab-separated rows under the sheet name", async () => {
    const bytes = zip({
      "content.xml": content(
        "<office:spreadsheet>" +
          '<table:table table:name="Prices">' +
          "<table:table-row><table:table-cell><text:p>Item</text:p></table:table-cell><table:table-cell><text:p>Cost</text:p></table:table-cell></table:table-row>" +
          "<table:table-row><table:table-cell><text:p>Tea</text:p><text:p>green</text:p></table:table-cell><table:table-cell/><table:table-cell><text:p>3</text:p></table:table-cell></table:table-row>" +
          "<table:table-row><table:table-cell/></table:table-row>" +
          "</table:table></office:spreadsheet>",
      ),
    });
    const text = await extractText(bytes, { mimeType: ODS, name: "a.ods" });
    expect(text).toBe("# Prices\nItem\tCost\nTea green\t\t3");
  });

  it("reads odp slides", async () => {
    const bytes = zip({
      "content.xml": content(
        '<office:presentation><draw:page draw:name="a"><text:p>First</text:p></draw:page><draw:page><text:p>Second</text:p></draw:page></office:presentation>',
      ),
    });
    expect(await extractText(bytes, { mimeType: ODP, name: "a.odp" })).toBe("# Slide 1\nFirst\n# Slide 2\nSecond");
  });
});

/** A one-page PDF with one line of text, with a correct cross-reference table. */
const pdf = (line: string): Uint8Array => {
  const stream = `BT /F1 18 Tf 72 700 Td (${line}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return strToU8(out);
};

describe("pdf", () => {
  it("reads the text of a page", async () => {
    const text = await extractText(pdf("Invoice number 1234"), { mimeType: "application/pdf", name: "a.pdf" });
    expect(text).toBe("Invoice number 1234");
  });

  it("does not consume the caller's bytes", async () => {
    const bytes = pdf("Twice");
    const hint = { mimeType: "application/pdf", name: "a.pdf" };
    expect(await extractText(bytes, hint)).toBe("Twice");
    expect(await extractText(bytes, hint)).toBe("Twice");
  });

  it("is null for a corrupt pdf", async () => {
    const hint = { mimeType: "application/pdf", name: "a.pdf" };
    expect(await extractText(strToU8("%PDF-1.4\nthis is not a pdf at all"), hint)).toBeNull();
    expect(await extractText(pdf("Cut short").subarray(0, 120), hint)).toBeNull();
  });
});

describe("svg and html", () => {
  it("reads svg text, tspans, title and desc, and nothing else", async () => {
    const svg =
      `${XML}<svg xmlns="http://www.w3.org/2000/svg"><title>A &amp; B chart</title><desc>Sales</desc>` +
      '<style>.a { fill: red }</style><rect width="1" height="1"/>' +
      '<text x="1" y="2">Total <tspan>2024</tspan></text>' +
      '<text><tspan x="0" dy="1em">Line one</tspan><tspan x="0" dy="1em">Line two</tspan></text></svg>';
    const text = await extractText(strToU8(svg), { mimeType: "image/svg+xml", name: "chart.svg" });
    expect(text).toBe("A & B chart\nSales\nTotal 2024\nLine one\nLine two");
  });

  it("converts html to text without wrapping, scripts or styles", async () => {
    const html =
      "<html><head><style>p{}</style><script>var x = 1;</script></head><body><h1>Heading</h1>" +
      "<p>One long paragraph with enough words in it to pass the usual eighty column wrapping point of the converter.</p>" +
      "<ul><li>first</li><li>second</li></ul></body></html>";
    const text = await extractText(strToU8(html), { mimeType: "text/html", name: "a.html" });
    expect(text).toContain("Heading");
    expect(text).toContain("One long paragraph with enough words in it to pass the usual eighty column wrapping point of the converter.");
    expect(text).toContain("first");
    expect(text).not.toContain("var x");
    expect(text).not.toContain("p{}");
  });
});

describe("plain text", () => {
  const hint = { mimeType: "text/plain", name: "a.txt" };

  it("reads utf-8 and strips a BOM", async () => {
    const bytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...strToU8("héllo\nwörld")]);
    expect(await extractText(bytes, hint)).toBe("héllo\nwörld");
  });

  it("reads utf-16 with a BOM, either order", async () => {
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("héllo", "utf16le")]);
    expect(await extractText(le, hint)).toBe("héllo");
    const be = Buffer.from(le);
    be.swap16();
    expect(await extractText(be, hint)).toBe("héllo");
  });

  it("reads the structured text types by mime type and by extension", async () => {
    const json = strToU8('{"a": 1}');
    expect(await extractText(json, { mimeType: "application/json", name: "x" })).toBe('{"a": 1}');
    expect(await extractText(json, { mimeType: "application/octet-stream", name: "data.json" })).toBe('{"a": 1}');
    expect(await extractText(strToU8("a,b\n1,2"), { mimeType: "text/csv", name: "t.csv" })).toBe("a,b\n1,2");
    expect(await extractText(strToU8("k: v"), { mimeType: "application/x-yaml", name: "c" })).toBe("k: v");
    expect(await extractText(strToU8("echo hi"), { mimeType: "", name: "run.sh" })).toBe("echo hi");
  });

  it("takes an unlabelled file for text when its head is valid utf-8 without NUL", async () => {
    const hint = { mimeType: "application/octet-stream", name: "notes" };
    expect(await extractText(strToU8("plain words, ünïcode"), hint)).toBe("plain words, ünïcode");
    expect(await extractText(Uint8Array.from([0x61, 0x62, 0xff, 0xfe, 0x00, 0x63]), hint)).toBeNull();
    expect(await extractText(Uint8Array.from([0x61, 0x00, 0x62]), hint)).toBeNull();
    expect(await extractText(Uint8Array.from([0x61, 0xff, 0x62]), hint)).toBeNull();
  });

  it("is null for an empty or blank file", async () => {
    expect(await extractText(new Uint8Array(0), hint)).toBeNull();
    expect(await extractText(strToU8(" \n\t"), hint)).toBeNull();
  });

  it("cuts text over the cap instead of failing", async () => {
    const line = "0123456789abcdef".repeat(64);
    const big = Buffer.from(`${line}\n`.repeat(Math.ceil(MAX_TEXT_BYTES / (line.length + 1)) + 10));
    const text = await extractText(big, hint);
    expect(text).not.toBeNull();
    expect(Buffer.byteLength(text ?? "")).toBeLessThanOrEqual(MAX_TEXT_BYTES);
    expect(Buffer.byteLength(text ?? "")).toBeGreaterThan(MAX_TEXT_BYTES - 4);
  });
});

describe("what has no text", () => {
  it("is null for a binary blob, an image, and an archive that holds nothing readable", async () => {
    const blob = Uint8Array.from({ length: 4096 }, (_, i) => (i * 7) % 256);
    expect(await extractText(blob, { mimeType: "application/octet-stream", name: "blob.bin" })).toBeNull();
    expect(await extractText(blob, { mimeType: "image/png", name: "a.png" })).toBeNull();
    expect(await extractText(zip({ "a.png": "x" }), { mimeType: "application/zip", name: "a.zip" })).toBeNull();
  });

  it("is null for a corrupt zip, for every zip format", async () => {
    const good = docx(para("Text"));
    const cut = good.subarray(0, Math.floor(good.length / 2));
    const noise = Uint8Array.from({ length: 300 }, (_, i) => (i * 31 + 7) % 256);
    for (const [mimeType, name] of [
      [DOCX, "a.docx"],
      [XLSX, "a.xlsx"],
      [PPTX, "a.pptx"],
      [ODT, "a.odt"],
      ["application/octet-stream", "a.bin"],
    ] as const) {
      expect(await extractText(cut, { mimeType, name })).toBeNull();
      expect(await extractText(noise, { mimeType, name })).toBeNull();
      expect(await extractText(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]), { mimeType, name })).toBeNull();
    }
  });

  it("is null for xml that is not well formed enough to hold text, and never throws on garbage", async () => {
    const hint = { mimeType: DOCX, name: "a.docx" };
    expect(await extractText(docx("<w:p><w:r><w:t>unterminated"), hint)).toBe("unterminated");
    expect(await extractText(docx("<<<>>> &&& <w:t"), hint)).toBeNull();
  });
});

describe("limits", () => {
  /** Sets the declared uncompressed size of every entry in a zip's central directory. */
  const declareSize = (bytes: Uint8Array, size: number): Uint8Array => {
    const copy = Uint8Array.from(bytes);
    const view = new DataView(copy.buffer);
    for (let i = 0; i + 46 <= copy.length; i++) {
      if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, size, true);
    }
    return copy;
  };

  it("skips a part that declares more than the part limit, without a crash", async () => {
    const bytes = declareSize(docx(para("Never inflated")), MAX_PART_BYTES + 1);
    expect(await extractText(bytes, { mimeType: DOCX, name: "bomb.docx" })).toBeNull();
  });

  it("survives a part that declares a size smaller than it inflates to", async () => {
    const bytes = declareSize(docx(para("Small")), 1024);
    const text = await extractText(bytes, { mimeType: DOCX, name: "a.docx" });
    // The declared size is a lie either way: fflate may inflate it or refuse it, but it must not throw.
    expect(text === null || text.includes("Small")).toBe(true);
  });

  it("refuses an archive with too many entries", async () => {
    const files: Record<string, Uint8Array> = { "word/document.xml": strToU8(`<w:body>${para("Hi")}</w:body>`) };
    for (let i = 0; i < MAX_ARCHIVE_ENTRIES; i++) files[`pad/${i}.txt`] = new Uint8Array(0);
    const many = zipSync(files, { level: 0 });
    expect(await extractText(many, { mimeType: DOCX, name: "many.docx" })).toBeNull();
    delete files["pad/0.txt"];
    expect(await extractText(zipSync(files, { level: 0 }), { mimeType: DOCX, name: "ok.docx" })).toBe("Hi");
  });
});

describe("how a file is recognised", () => {
  it("falls back to the extension when the mime type is generic or wrong", async () => {
    const bytes = docx(para("By extension"));
    expect(await extractText(bytes, { mimeType: "application/octet-stream", name: "a.docx" })).toBe("By extension");
    expect(await extractText(bytes, { mimeType: "text/plain", name: "a.DOCX" })).toBe("By extension");
    expect(await extractText(bytes, { mimeType: "", name: "dir.v2/a.docx" })).toBe("By extension");
    expect(await extractText(pdf("Pdf line"), { mimeType: "application/octet-stream", name: "scan.pdf" })).toBe("Pdf line");
  });

  it("recognises a pdf or an office zip with no useful type at all, from its bytes", async () => {
    const generic = { mimeType: "application/octet-stream", name: "download" };
    expect(await extractText(pdf("Sniffed pdf"), generic)).toBe("Sniffed pdf");
    expect(await extractText(docx(para("Sniffed docx")), generic)).toBe("Sniffed docx");
    expect(
      await extractText(zip({ "content.xml": "<text:p>Sniffed odf</text:p>", "META-INF/manifest.xml": "<m/>" }), generic),
    ).toBe("Sniffed odf");
  });

  it("prefers a specific mime type over the extension", async () => {
    expect(await extractText(pdf("Mime wins"), { mimeType: "application/pdf", name: "a.txt" })).toBe("Mime wins");
  });
});

describe("xml entities", () => {
  it("decodes the five named entities and numeric references, and leaves the rest alone", () => {
    expect(decodeXmlEntities("&amp; &lt; &gt; &quot; &apos;")).toBe("& < > \" '");
    expect(decodeXmlEntities("&#65;&#x42;&#x1F600;")).toBe("AB\u{1F600}");
    expect(decodeXmlEntities("&nbsp; &#xD800; &#99999999; &amp;amp; &")).toBe("&nbsp; &#xD800; &#99999999; &amp; &");
  });

  it("decodes entities in document text and attributes", async () => {
    const bytes = docx(para("&lt;tag&gt; &#x263A; &quot;q&quot;"));
    expect(await extractText(bytes, { mimeType: DOCX, name: "a.docx" })).toBe('<tag> ☺ "q"');
  });
});

describe("a hostile xml part", () => {
  const timed = async (run: () => Promise<unknown>): Promise<number> => {
    const started = performance.now();
    await run();
    return performance.now() - started;
  };

  it("with a megabyte of an unterminated tag is scanned in linear time", async () => {
    const hostile = `${XML}<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>kept</w:t></w:r></w:p></w:body></w:document>${"<".repeat(1000)}${"a".repeat(1_000_000)}`;
    const bytes = docx("", { "word/document.xml": hostile });
    let text: string | null = null;
    expect(await timed(async () => void (text = await extractText(bytes, { mimeType: DOCX, name: "a.docx" })))).toBeLessThan(1000);
    expect(text).toContain("kept");
  });

  it("with many stray angle brackets, an unclosed quote or an unclosed comment is scanned in linear time", async () => {
    const parts = ["<".repeat(500_000), `${"<a ".repeat(100_000)}"x`, `${"<!-- ".repeat(100_000)}`, `${"<![CDATA[ ".repeat(100_000)}`, `${"<? ".repeat(100_000)}`];
    for (const part of parts) {
      const bytes = docx("", { "word/document.xml": `<w:t>start</w:t>${part}` });
      expect(await timed(() => extractText(bytes, { mimeType: DOCX, name: "a.docx" }))).toBeLessThan(1000);
    }
  });
});
