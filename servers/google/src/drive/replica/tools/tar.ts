/**
 * A tar archive's pieces, written by hand: ustar headers, with a PAX extended
 * header in front of any entry whose name is long or not plain ASCII, or whose
 * size does not fit ustar's 11 octal digits. Entries are regular files only.
 * The caller writes `header`, the file's bytes, then `padding`, and ends the
 * archive with TAR_END.
 */
const BLOCK = 512;
/** Largest value 11 octal digits hold: 8 GiB less one. */
const OCTAL_11 = 0o77777777777;

export const TAR_END: Uint8Array = new Uint8Array(BLOCK * 2);

export type TarFile = {
  /** Slash-separated and relative: the caller has made every segment safe. */
  readonly name: string;
  readonly size: number;
  /** Seconds since 1970. */
  readonly mtime: number;
};

const octal = (value: number, width: number): string => `${Math.max(0, Math.min(value, 8 ** (width - 1) - 1)).toString(8).padStart(width - 1, "0")}\0`;

const put = (block: Uint8Array, at: number, text: string): void => {
  block.set(Buffer.from(text, "latin1"), at);
};

const rawHeader = (name: string, size: number, mtime: number, type: "0" | "x"): Uint8Array => {
  const block = new Uint8Array(BLOCK);
  put(block, 0, name.slice(0, 100));
  put(block, 100, "0000644\0");
  put(block, 108, "0000000\0");
  put(block, 116, "0000000\0");
  put(block, 124, octal(size, 12));
  put(block, 136, octal(mtime, 12));
  put(block, 148, "        ");
  put(block, 156, type);
  put(block, 257, "ustar\0");
  put(block, 263, "00");
  const sum = block.reduce((total, byte) => total + byte, 0);
  put(block, 148, `${sum.toString(8).padStart(6, "0")}\0 `);
  return block;
};

/** One PAX record, "<length> <key>=<value>\n", whose length counts its own digits. */
const record = (key: string, value: string): Buffer => {
  const body = Buffer.byteLength(` ${key}=${value}\n`, "utf8");
  let length = body + String(body).length;
  if (String(length).length !== String(body).length) length = body + String(length).length;
  return Buffer.from(`${length} ${key}=${value}\n`, "utf8");
};

export const padding = (size: number): number => (BLOCK - (size % BLOCK)) % BLOCK;

const plain = (name: string): string => name.replace(/[^\x20-\x7e]/g, "_");

/** The bytes that come before a file's own: an optional PAX header, then the file's ustar header. */
export const header = (file: TarFile): Uint8Array => {
  const extended: Buffer[] = [];
  const longName = Buffer.byteLength(file.name, "utf8") > 100 || plain(file.name) !== file.name;
  if (longName) extended.push(record("path", file.name));
  if (file.size > OCTAL_11) extended.push(record("size", String(file.size)));
  const main = rawHeader(longName ? plain(file.name) : file.name, Math.min(file.size, OCTAL_11), file.mtime, "0");
  if (extended.length === 0) return main;
  const data = Buffer.concat(extended);
  const dataBlocks = Buffer.concat([data, Buffer.alloc(padding(data.length))]);
  return Buffer.concat([rawHeader(`PaxHeader/${plain(file.name.split("/").pop() ?? "file").slice(0, 80)}`, data.length, file.mtime, "x"), dataBlocks, main]);
};
