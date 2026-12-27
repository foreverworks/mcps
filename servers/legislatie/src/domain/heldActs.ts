import { CODES, foldName, PORTAL_HOME, pageUrl, portalIdOf } from "./acts.js";
import { fail, inputError, notFound } from "./errors.js";
import { type Reference, referenceOf, sameNumber, sameReference } from "./references.js";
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

/** The held act a citation names, when it names exactly one: the document its last words name, else the act itself. */
const cited = (acts: readonly HeldAct[], input: string, reference: Reference): HeldAct | undefined => {
  const withReference = acts.map((act) => ({ act, own: referenceOf(act.act) ?? NOWHERE }));
  const same = withReference.filter(({ own }) => sameReference(reference, own));
  const named = same.filter(({ own }) => own.rest !== "" && own.rest === reference.rest);
  const chosen = named.length === 1 ? named : same.filter(({ own }) => own.rest === "");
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
  const name = nameKey(text);
  const exact = acts.filter((act) => [act.key, act.name, act.act, ...(act.title === undefined ? [] : [act.title]), ...aliasesOf(act)].some((known) => nameKey(known) === name));
  const byKey = exact.find((act) => nameKey(act.key) === name);
  if (byKey !== undefined) return byKey.docId;
  if (exact.length === 1 && exact[0] !== undefined) return exact[0].docId;
  if (exact.length > 1) return fail(inputError(`"${text}" names more than one act held here: ${listed(exact)}. Pass the key of the one you mean`));
  const reference = referenceOf(text);
  const act = reference === undefined ? undefined : cited(acts, text, reference);
  return act?.docId ?? notHeld(acts, `"${text}" names no act held here`, `The Portal Legislativ has the others: ${PORTAL_HOME}`);
};
