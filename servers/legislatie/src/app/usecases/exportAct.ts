import { compact } from "@foreverworks/mcp-kit";

import { fail, inputError } from "../../domain/errors.js";
import { type ExportPosition, exportPage, SECTIONS, type Section, sectionSizes, START } from "../../domain/export.js";
import type { Documents } from "../documents.js";
import { actFields, type ActRequest, readAct } from "./common.js";

/** What one page carries: more than a reading call, since an export is read by a program that keeps a copy. */
export const MAX_EXPORT_ITEMS = 200;
export const MAX_EXPORT_CHARS = 100_000;

export type ExportActArgs = ActRequest & { readonly cursor: string | undefined; readonly notes: boolean };

/** What a cursor holds: the act asked for (`b`, its document id), the page read (its id and consolidation date, and the as_of that chose it) where to go on, and the edition of the text (`e`), when the source tells one. */
type Cursor = { readonly v: 1; readonly b: number; readonly d: number; readonly c: string | null; readonly a: string | null; readonly s: Section; readonly i: number; readonly o: number; readonly e?: string | undefined };

const encode = (cursor: Cursor): string => Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");

const BAD_CURSOR = "the cursor is not one this tool handed out: start the export again without a cursor";

const decode = (raw: string): Cursor => {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(raw.trim(), "base64url").toString("utf8"));
  } catch {
    return fail(inputError(BAD_CURSOR));
  }
  const c = value as Partial<Cursor> | null;
  const isNat = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;
  const isDateOrNull = (d: unknown): d is string | null => d === null || (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (c === null || typeof c !== "object" || c.v !== 1 || !isNat(c.b) || !isNat(c.d) || !isDateOrNull(c.c) || !isDateOrNull(c.a) || !SECTIONS.includes(c.s as Section) || !isNat(c.i) || !isNat(c.o) || (c.e !== undefined && typeof c.e !== "string")) {
    return fail(inputError(BAD_CURSOR));
  }
  return c as Cursor;
};

/** A whole act, a page at a time: the preamble, articles, points and passages, annexes, with a cursor to the next page. */
export const exportAct = async (documents: Documents, args: ExportActArgs) => {
  const cursor = args.cursor === undefined || args.cursor.trim() === "" ? undefined : decode(args.cursor);
  const asked = await documents.resolve(args.act);
  if (cursor !== undefined && cursor.b !== asked) {
    return fail(inputError(`this cursor belongs to an export of document ${cursor.b}, not of "${args.act}" (document ${asked}): pass the act it was handed out for, or start again without a cursor`));
  }
  if (cursor !== undefined && args.asOf !== undefined && args.asOf !== cursor.a) {
    return fail(inputError(`this export began ${cursor.a === null ? "without as_of" : `with as_of ${cursor.a}`}: continue it the same way, or start again without a cursor`));
  }
  const r = await readAct(documents, { ...args, asOf: cursor === undefined ? args.asOf : (cursor.a ?? undefined) });
  const { doc } = r;
  // The day the text is of: a cursor of one text is refused for another.
  const consolidatedOn = doc.form.kind === "consolidated" ? doc.form.consolidatedOn : doc.form.kind === "unrecorded" ? doc.form.dated : null;
  if (cursor !== undefined && (cursor.d !== doc.docId || cursor.c !== consolidatedOn)) {
    return fail(
      inputError(
        `the act changed since this export began: it read document ${cursor.d}${cursor.c === null ? "" : ` of ${cursor.c}`}, and the act now reads as document ${doc.docId}${consolidatedOn === null ? "" : ` of ${consolidatedOn}`}. Start the export again without a cursor${cursor.c === null ? "" : `, or start it with as_of ${cursor.c} to finish the earlier form`}.`,
      ),
    );
  }
  if (cursor !== undefined && cursor.e !== r.edition) {
    return fail(inputError("the text of this act was corrected since this export began, so its pages would not fit together: start the export again without a cursor"));
  }
  const from: ExportPosition = cursor === undefined ? START : { section: cursor.s, index: cursor.i, offset: cursor.o };
  const page = exportPage(doc, from, { maxItems: MAX_EXPORT_ITEMS, maxChars: MAX_EXPORT_CHARS, notes: args.notes });
  const next =
    page.next === undefined
      ? undefined
      : encode({ v: 1, b: asked, d: doc.docId, c: consolidatedOn, a: r.asOf ?? null, s: page.next.section, i: page.next.index, o: page.next.offset, e: r.edition });
  const sizes = sectionSizes(doc);
  return compact({
    ...actFields(r, next === undefined ? "This is the last page of the export." : "Pass next_cursor, with the same act, for the next page."),
    totals: { preamble: sizes.preamble === 1, articles: sizes.articles, points: sizes.points, annexes: sizes.annexes },
    count: page.items.length,
    items: page.items.map((item) =>
      compact({
        kind: item.kind,
        label: item.label,
        number: item.number,
        heading: item.heading,
        name: item.name,
        position: item.position,
        path: [...item.path],
        offset: item.offset,
        chars: item.chars,
        text: item.text,
        notes: item.notes,
        continues: item.continues,
      }),
    ),
    done: next === undefined,
    next_cursor: next,
  });
};
