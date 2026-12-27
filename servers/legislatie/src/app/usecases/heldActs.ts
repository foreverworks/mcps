import { compact } from "@foreverworks/mcp-kit";

import { foldName, pageUrl, PORTAL_HOME } from "../../domain/acts.js";
import { fail, inputError } from "../../domain/errors.js";
import { aliasesOf, datedTexts, type HeldAct, heldForm } from "../../domain/heldActs.js";
import { referenceOf, type Series } from "../../domain/references.js";
import { stem } from "../../domain/search.js";

/** The copy a hosted server answers from, as the tools about the copy itself see it. */
export type HeldCopy = {
  readonly acts: readonly HeldAct[];
  /** The dataset and the revision of it. */
  readonly dataset: string;
  readonly revision: string;
  readonly builtAt: string;
  /** Why a newer copy could not be loaded, when one could not. */
  readonly stale?: string | undefined;
};
/** `staleAfterMs`: how long after its last comparison with the portal a copy is old. */
export type HeldCopyPort = { readonly copy: () => Promise<HeldCopy>; readonly now: () => number; readonly staleAfterMs: number };

/** The oldest of the acts' comparisons with the portal; undefined when one was not recorded. */
const checkedAt = (acts: readonly HeldAct[]): string | undefined => {
  const times = acts.map((act) => act.checkedAt);
  return times.reduce((a, b) => (a === null || b === null ? null : a < b ? a : b), times[0] ?? null) ?? undefined;
};

const lineOf = (act: HeldAct) => {
  const newest = act.held[0];
  const form = newest === undefined ? undefined : heldForm(act, newest);
  const listed = act.listed?.map((version) => version.consolidatedOn).sort().at(-1);
  return {
    key: act.key,
    name: act.name,
    act: act.act,
    doc_id: act.docId,
    url: pageUrl(act.docId),
    // A consolidation's day only for a text known to be one: the text as published is filed under the act's own date.
    consolidated_on: form === "consolidated" ? newest?.date : undefined,
    dated_on: form === undefined ? newest?.date : undefined,
    newer_on_portal: listed !== undefined && newest !== undefined && listed > newest.date ? listed : undefined,
  };
};

const UNDATED_NOTE =
  "An act with dated_on in place of consolidated_on: the copy does not record whether its text is a consolidation of that day or the act as first published (or republished, which is filed under the act's own date), so as_of does not choose that text.";

const ELSEWHERE = `Any other act, and the acts that amended these, are on the Portal Legislativ: ${PORTAL_HOME}`;

/** Every act held, with the day its text was consolidated to. */
export const heldCodes = async (port: HeldCopyPort) => {
  const { acts } = await port.copy();
  return compact({
    ok: true as const,
    count: acts.length,
    codes: acts.map((act) => {
      const aliases = aliasesOf(act);
      const dated = datedTexts(act);
      return compact({ ...lineOf(act), consolidations: dated.length, oldest: dated.at(-1)?.date, aliases: aliases.length === 0 ? undefined : [...aliases] });
    }),
    checked_at: checkedAt(acts),
    note: [
      `These are all the acts this server holds. Pass a key, a name or a number ("OUG 44/2008") as \`act\` to the other tools.`,
      acts.some((act) => act.held[0] !== undefined && heldForm(act, act.held[0]) === undefined) ? UNDATED_NOTE : undefined,
      ELSEWHERE,
    ]
      .filter((sentence) => sentence !== undefined)
      .join(" "),
  });
};

export type SearchHeldArgs = { readonly title: string | undefined; readonly number: string | undefined; readonly year: number | undefined; readonly type: string | undefined };

/** How an act's series is written out, for a type given in words. */
const TYPES: Readonly<Record<Series, string>> = {
  lege: "lege",
  oug: "oug ordonanta de urgenta",
  og: "og ordonanta",
  hg: "hg hotarare",
  omf: "ordin omf omfp",
  opanaf: "ordin opanaf",
  ordin: "ordin",
};

/** Words that say nothing of which act is meant. */
const EMPTY_WORDS: ReadonlySet<string> = new Set(["pentru", "privind", "prin", "din", "de", "a", "al", "ale", "si", "in", "la", "cu", "nr"]);

/** Whether a text has every word of a query, endings and diacritics forgiven, a word's beginning enough. */
const hasWords = (text: string, query: string): boolean => {
  const there = foldName(text).split(" ");
  const all = foldName(query).split(" ").filter((word) => word !== "");
  const telling = all.filter((word) => !EMPTY_WORDS.has(word));
  return (telling.length > 0 ? telling : all).every((word) => there.some((other) => other.startsWith(word) || stem(other) === stem(word)));
};

const yearOf = (act: HeldAct): number | undefined => {
  const cited = referenceOf(act.act)?.year ?? Number(/\b(?:1[89]|20)\d{2}\b/.exec(act.act)?.[0]);
  return Number.isNaN(cited) ? undefined : cited;
};

const filled = (value: string | undefined): string | undefined => (value === undefined || value.trim() === "" ? undefined : value.trim());

/** The held acts whose title, number, year and type are the ones asked for. */
export const searchHeld = async (port: HeldCopyPort, args: SearchHeldArgs) => {
  const title = filled(args.title);
  const type = filled(args.type);
  const number = filled(args.number);
  if (title === undefined && type === undefined && number === undefined && args.year === undefined) return fail(inputError("give at least one of title, number, year or type; `codes` lists every act held"));
  const cited = number === undefined ? undefined : /^(?:nr\.?\s*)?([\d.]+)(?:\s*\/\s*(\d{4}))?$/i.exec(number);
  if (cited === null) return fail(inputError(`number is an act's number, such as "227" or "227/2015", not "${number}"`));
  const digits = cited?.[1]?.replace(/\./g, "").replace(/^0+(?=\d)/, "");
  const year = args.year ?? (cited?.[2] === undefined ? undefined : Number(cited[2]));
  const { acts } = await port.copy();
  const found = acts.filter((act) => {
    const reference = referenceOf(act.act);
    return (
      (title === undefined || hasWords([act.key, act.name, act.act, act.title ?? "", ...aliasesOf(act)].join(" "), title)) &&
      (digits === undefined || reference?.number === digits) &&
      (year === undefined || yearOf(act) === year) &&
      (type === undefined || hasWords([act.name, act.title ?? "", reference?.series === undefined ? act.act : TYPES[reference.series]].join(" "), type))
    );
  });
  return {
    ok: true as const,
    count: found.length,
    held: acts.length,
    acts: found.map((act) => compact({ ...lineOf(act), title: act.title, number: referenceOf(act.act)?.number, year: yearOf(act) })),
    note:
      found.length === 0
        ? `None of the ${acts.length} acts held here matches. That says nothing of the act itself, only that this server does not hold it: \`codes\` lists what it holds. ${ELSEWHERE}`
        : `Only the ${acts.length} acts held here are searched, by their titles, not their texts: search_in_act searches the text of one. ${ELSEWHERE}`,
  };
};

const DAY_MS = 86_400_000;

/** What copy is being served, and whether it is as new as it should be. */
export const heldHealth = async (port: HeldCopyPort) => {
  const { acts, dataset, revision, builtAt, stale } = await port.copy();
  const checked = checkedAt(acts);
  const age = checked === undefined ? 0 : port.now() - Date.parse(checked);
  const notes = [
    checked === undefined ? "When the copy was last compared with the portal is not recorded." : age > port.staleAfterMs ? `The copy was last compared with the portal ${Math.floor(age / DAY_MS)} days ago: it should be compared every night.` : undefined,
    stale,
  ].filter((note) => note !== undefined);
  return compact({
    ok: true as const,
    source: `A nightly copy of ${PORTAL_HOME}, from the public dataset ${dataset}`,
    acts: acts.length,
    consolidations: acts.reduce((sum, act) => sum + act.held.length, 0),
    checked_at: checked,
    built_at: builtAt,
    revision,
    note: notes.join(" ") || undefined,
  });
};
