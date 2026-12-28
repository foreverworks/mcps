import { CODES, foldName, PORTAL_HOME, pageUrl, portalIdOf } from "./acts.js";
import { fail, inputError, notFound } from "./errors.js";
import { type Reference, referenceOf, sameNumber, sameReference } from "./references.js";
import { stem } from "./search.js";
import type { Form, Version } from "./types.js";

/**
 * The acts a copy of the portal holds, as its register lists them, and how a caller's words name one of them: a key,
 * a name, an alias, a title, a citation ("OUG 44/2008"), a document id or a portal address. Words that fit no act, or
 * more than one, are a failure that says what is held; nothing is ever guessed.
 */

/** One consolidation held: its day, and the portal's document id for it. */
export type HeldVersion = { readonly date: string; readonly docId: number };

/** One act of the register. */
export type HeldAct = {
  readonly key: string;
  readonly name: string;
  /** The act's reference: "OUG nr. 44/2008". */
  readonly act: string;
  /** Its title as the portal heads the page; undefined while it was not recorded. */
  readonly title?: string;
  readonly form?: Form["kind"];
  /** The base document id: the portal's page for it shows the newest consolidation. */
  readonly docId: number;
  /** When the act's page was last compared with the portal, ISO UTC; null when it was not recorded. */
  readonly checkedAt: string | null;
  /** Changes when anything held of the act changes, a correction of an old text included: what an export under way is held to. */
  readonly edition: string;
  /** The consolidations held, newest first; at least one. */
  readonly held: readonly HeldVersion[];
  /** The consolidations the portal lists, newest first (none for an act never consolidated); undefined while the list was not recorded. */
  readonly listed?: readonly Version[];
};

/** Every name an act answers to, folded; "nr." is left out of them, as people leave it out. */
const nameKey = (text: string): string => foldName(text).replace(/\bnr\b ?/g, "");

/** The other names of an act people know by name (domain/acts.ts). */
export const aliasesOf = (act: HeldAct): readonly string[] => CODES.find((code) => code.key === act.key)?.aliases ?? [];

const listed = (acts: readonly HeldAct[]): string => acts.map((act) => `${act.key} (${act.act})`).join(", ");

const MORE = "`codes` lists them, and `search_acts` finds one by words of its title, its number or its year";

/** What is said of an act that is not held, so that nobody takes the silence for an answer. */
const notHeld = (acts: readonly HeldAct[], what: string, page: string): never =>
  fail(notFound(`${what}. This server answers from a copy of ${acts.length} acts: ${MORE}. ${page}`));

/** The document's page, for a reader who has to go there. */
const goThere = (docId: number): string => `The Portal Legislativ has the page of document ${docId}: ${pageUrl(docId)}`;

/** Where a document id stands in the copy. */
export type HeldPlace =
  /** The act's base id, whose page shows the newest consolidation, or the id of the newest held. */
  | { readonly act: HeldAct; readonly version: HeldVersion }
  /** A consolidation the portal lists and the copy does not hold. */
  | { readonly act: HeldAct; readonly absent: Version };

/**
 * The form of a text held, as far as the copy can tell; undefined when it cannot. A text's day is a consolidation's day
 * only for a consolidation: the text as first published is filed under the act's own date, and a republished one too,
 * so its day says nothing of when that text was in force. The newest text's form is recorded with it (act.form), and
 * the portal's list, when recorded, says which days were consolidations. Without them, only an act's first text can be
 * the one as published: every later one the copy took was a consolidation the portal listed.
 */
export const heldForm = (act: HeldAct, version: HeldVersion): Form["kind"] | undefined => {
  if (version.date === act.held[0]?.date && act.form !== undefined) return act.form;
  if (act.listed !== undefined) return act.listed.some((listed) => listed.consolidatedOn === version.date) ? "consolidated" : undefined;
  return version.date !== act.held.at(-1)?.date ? "consolidated" : undefined;
};

/** The texts held that as_of can choose by their day: the consolidations, newest first. */
export const datedTexts = (act: HeldAct): readonly HeldVersion[] => act.held.filter((version) => heldForm(act, version) === "consolidated");

const newestOf = (act: HeldAct): HeldVersion => act.held[0] ?? fail(notFound(`the copy holds no text of ${act.name} (${act.act})`));

/** The act and consolidation of a document id; fails for one that is not held, with the page that has it. */
export const placeOf = (acts: readonly HeldAct[], docId: number): HeldPlace => {
  const base = acts.find((act) => act.docId === docId);
  if (base !== undefined) return { act: base, version: newestOf(base) };
  for (const act of acts) {
    // Newest first: an id that several consolidations were recorded under is the newest one's.
    const version = act.held.find((held) => held.docId === docId);
    if (version !== undefined) return { act, version };
  }
  for (const act of acts) {
    const absent = act.listed?.find((version) => version.docId === docId);
    if (absent !== undefined) return { act, absent };
  }
  return notHeld(acts, `document ${docId} is not held here`, goThere(docId));
};

/** The other documents published under the act's own number: the norms an order approves, the order of a set of norms. */
export const relatedTo = (acts: readonly HeldAct[], act: HeldAct): readonly HeldAct[] => {
  const reference = referenceOf(act.act);
  return reference === undefined ? [] : acts.filter((other) => other.key !== act.key && sameReference(reference, referenceOf(other.act) ?? NOWHERE));
};
const NOWHERE: Reference = { series: undefined, number: "", year: 0, rest: "" };

/** Words that say nothing of which document is meant. */
const EMPTY_WORDS: ReadonlySet<string> = new Set(["pentru", "privind", "prin", "din", "de", "a", "al", "ale", "si", "in", "la", "cu", "nr", "privire", "aprobarea", "aprobare"]);

/** The words of a text that tell one document from another, folded. */
const tellingWords = (text: string): readonly string[] => foldName(text).split(" ").filter((word) => word.length > 1 && !EMPTY_WORDS.has(word));

/** Whether every telling word of `words` is in `text`, endings forgiven. */
const hasAll = (text: string, words: readonly string[]): boolean => {
  const there = tellingWords(text);
  return words.length > 0 && words.every((word) => there.some((other) => other.startsWith(word) || stem(other) === stem(word)));
};

/** What follows a citation when it points into the act itself: its article, paragraph, letter, point. */
const WITHIN = /^(?:art(?:icol(?:ul)?)?|alin(?:eat(?:ul)?)?|lit(?:era)?|pct|punct(?:ul)?|par(?:agraf(?:ul)?)?)\b/;

/**
 * What a citation says of the act's text, not of which document it is: "cu modificările și completările ulterioare",
 * "republicată", "actualizată". Matched on folded words, so with or without diacritics and commas.
 */
const OF_ITS_TEXT = /\b(?:(?:cu|si) (?:modificarile|completarile)(?: si (?:modificarile|completarile))?(?: sale)? ulterioare|(?:forma )?(?:republicat|actualizat|consolidat|modificat|completat)[aei]?(?: si (?:completat|modificat)[aei]?)?|in vigoare)\b/g;

/** Words that name a document published beside an act, not the act: its norms, rules, instructions, annexes, forms. */
const COMPANION = /^(?:norm|metodolog|instructiun|regulament|reglementar|anex|formular|ordin|hotar|ghid|preciz)/;

/** The names a held act answers to besides its number. */
const namesOf = (act: HeldAct): string => [act.key.replace(/-/g, " "), act.name, act.title ?? "", ...aliasesOf(act)].join(" ");

/**
 * The held act a citation names, when it names exactly one: the document its last words name, else the act itself.
 * Last words that name a document published beside the act (its norms, rules, annexes: COMPANION), or that another
 * document held fits better, are a question back with the documents they may mean: the act itself is never taken in
 * their place ("Legea 227/2015 normele metodologice" are not the Codul fiscal). Other words describe the act ("Legea
 * 31/1990 a societăților comerciale"), and what is said of its text ("cu modificările ulterioare") is no word of its name.
 */
const cited = (acts: readonly HeldAct[], input: string, reference: Reference): HeldAct | undefined => {
  const withReference = acts.map((act) => ({ act, own: referenceOf(act.act) ?? NOWHERE }));
  const same = withReference.filter(({ own }) => sameReference(reference, own));
  const named = same.filter(({ own }) => own.rest !== "" && own.rest === reference.rest);
  const parent = same.filter(({ own }) => own.rest === "");
  const rest = reference.rest.replace(OF_ITS_TEXT, " ").replace(/\s+/g, " ").trim();
  // The words no name of the act itself holds ("Legea 227/2015 privind Codul fiscal" leaves none).
  const left = WITHIN.test(rest) ? [] : tellingWords(rest).filter((word) => !parent.some(({ act }) => hasAll(namesOf(act), [word])));
  if (named.length === 0 && left.length > 0 && same.length > 0) {
    // Besides those, a document of another number whose names hold those words and speak of the act cited: the norms of a code.
    const about = (act: HeldAct): boolean => (act.title ?? "").includes(`${reference.number}/${reference.year}`) || parent.some(({ act: cited_ }) => hasAll(namesOf(act), tellingWords(cited_.name)));
    const besides = acts.filter((act) => !same.some((one) => one.act === act) && hasAll(namesOf(act), left) && about(act));
    const companion = left.some((word) => COMPANION.test(word));
    if (besides.length > 0 || companion || same.length > 1 || parent.length === 0) {
      const maybe = [...same.map(({ act }) => act), ...besides];
      return fail(inputError(`"${input}" names ${reference.series === undefined ? "an act" : "the act"} numbered ${reference.number}/${reference.year} and then "${reference.rest}", which is none of the documents held under that number. It may be: ${listed(maybe)}. Pass the key of the one you mean`));
    }
  }
  const chosen = named.length === 1 ? named : parent;
  if (chosen.length === 1) return chosen[0]?.act;
  if (same.length > 0) return fail(inputError(`"${input}" fits more than one document held here: ${listed(same.map(({ act }) => act))}. Pass the key of the one you mean`));
  // An order whose issuer is not named, or a number alone: another issuer's act has the same number, so it is asked, not assumed.
  if (reference.series !== undefined && reference.series !== "ordin") return undefined;
  const likely = withReference.filter(({ own }) => sameNumber(reference, own)).map(({ act }) => act);
  return likely.length === 0 ? undefined : fail(inputError(`"${input}" does not say who issued the act, and acts of different issuers share numbers. Held here with this number: ${listed(likely)}. Pass its key if it is the one you mean`));
};

/** The document id of the act a caller's words name: a base id for a name or a citation, the id itself for an id or an address. */
export const resolveHeld = (acts: readonly HeldAct[], input: string): number => {
  const text = input.trim();
  if (text === "") return fail(inputError(`the act is empty: give a key, a name, a citation ("OUG 44/2008"), a document id or a portal address; ${MORE}`));
  const portal = portalIdOf(text);
  if (portal !== undefined) return "docId" in portal ? portal.docId : fail(inputError(`"${text}" ${portal.wrong}`));
  // A name is matched without what it says of the act's text ("Codul fiscal actualizat" is the Codul fiscal).
  const plainKey = (words: string): string => nameKey(words).replace(OF_ITS_TEXT, " ").replace(/\s+/g, " ").trim();
  const name = plainKey(text);
  const exact = acts.filter((act) => [act.key, act.name, act.act, ...(act.title === undefined ? [] : [act.title]), ...aliasesOf(act)].some((known) => plainKey(known) === name));
  const byKey = exact.find((act) => plainKey(act.key) === name);
  if (byKey !== undefined) return byKey.docId;
  if (exact.length === 1 && exact[0] !== undefined) return exact[0].docId;
  if (exact.length > 1) return fail(inputError(`"${text}" names more than one act held here: ${listed(exact)}. Pass the key of the one you mean`));
  const reference = referenceOf(text);
  const act = reference === undefined ? undefined : cited(acts, text, reference);
  return act?.docId ?? notHeld(acts, `"${text}" names no act held here`, `The Portal Legislativ has the others: ${PORTAL_HOME}`);
};
