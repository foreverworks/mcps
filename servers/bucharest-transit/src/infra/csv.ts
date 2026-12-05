/**
 * CSV as GTFS writes it (RFC 4180: commas, double quotes doubled inside a
 * quoted field, CRLF or LF, an optional UTF-8 byte order mark). A callback per
 * row, so stop_times.txt, 1.5 million rows, never becomes an array of arrays.
 * Pure.
 */

export type Columns = { readonly index: (name: string) => number };

/** Calls `row` with each data row's fields, after reading the header. Returns the header's columns. */
export const eachRow = (text: string, row: (fields: readonly string[], columns: Columns) => void): Columns => {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let header: string[] | undefined;
  let columns: Columns = { index: () => -1 };
  let fields: string[] = [];
  let field = "";
  let i = 0;
  const n = source.length;
  const endRow = (): void => {
    fields.push(field);
    field = "";
    if (header === undefined) {
      header = fields.map((f) => f.trim());
      const at = new Map(header.map((name, k) => [name, k]));
      columns = { index: (name) => at.get(name) ?? -1 };
    } else if (!(fields.length === 1 && fields[0] === "")) {
      row(fields, columns);
    }
    fields = [];
  };
  while (i < n) {
    const c = source.charCodeAt(i);
    if (c === 34 /* " */ && field === "") {
      // A quoted field: up to the closing quote, "" is one quote.
      let j = i + 1;
      let value = "";
      for (;;) {
        const q = source.indexOf('"', j);
        if (q === -1) {
          value += source.slice(j);
          j = n;
          break;
        }
        value += source.slice(j, q);
        if (source.charCodeAt(q + 1) === 34) {
          value += '"';
          j = q + 2;
        } else {
          j = q + 1;
          break;
        }
      }
      field = value;
      i = j;
      continue;
    }
    if (c === 44 /* , */) {
      fields.push(field);
      field = "";
      i += 1;
      continue;
    }
    if (c === 10 || c === 13) {
      endRow();
      i += c === 13 && source.charCodeAt(i + 1) === 10 ? 2 : 1;
      continue;
    }
    // A run of plain characters up to the next separator.
    let j = i + 1;
    while (j < n) {
      const d = source.charCodeAt(j);
      if (d === 44 || d === 10 || d === 13) break;
      j += 1;
    }
    field += source.slice(i, j);
    i = j;
  }
  if (field !== "" || fields.length > 0) endRow();
  return columns;
};
