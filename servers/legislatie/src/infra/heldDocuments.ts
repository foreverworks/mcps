import { type DataPack, type Follower, PackReplacedError } from "@foreverworks/mcp-kit/worker";

import type { Documents, Read, SourceWords, Unrecorded } from "../app/documents.js";
import type { HeldCopyPort } from "../app/usecases/heldActs.js";
import { pageUrl } from "../domain/acts.js";
import { drift, fail, notFound } from "../domain/errors.js";
import { type HeldUnit, heldDocument, namedAs } from "../domain/held.js";
import { datedTexts, type HeldAct, heldForm, type HeldVersion, placeOf, relatedTo, resolveHeld } from "../domain/heldActs.js";
import type { Form, LegalDocument, Version } from "../domain/types.js";
import { ACTS_PART, type HistoryPart, historyPart, type NowPart, nowPart, OPEN_END, type OrdersPart, ordersPart, type Own, type OwnPart, ownPart, PACK_FORMAT, readPart, type Register, spanOf } from "./pack.js";

/** A pack as it is held: its register, the documents put together from it last, and the ones being put together. */
export type Holdings = { readonly pack: DataPack; readonly register: Register; readonly kept: Map<string, Kept>; readonly loading: Map<string, Promise<Kept>> };
/** A document put together, what was recorded of it besides its units (null: nothing), the same of the act's newest text, and what it weighs. */
type Kept = { readonly doc: LegalDocument; readonly own: Own | null; readonly newestOwn: Own | null; readonly bytes: number };

/** Opens the pack for followPointer: the catalog and the register, no text. */
export const openHoldings = async (pack: DataPack): Promise<Holdings> => {
  const register = await readPart<Register>(pack, ACTS_PART);
  if (register.format !== PACK_FORMAT) throw new Error(`the register is in format ${String(register.format)}, not ${PACK_FORMAT}`);
  return { pack, register, kept: new Map(), loading: new Map() };
};

/**
 * How much text is kept put together, in bytes of the parts it came from. An isolate has 128 MB for all the requests
 * it serves at once, and a document takes far more than its bytes once it was searched: the Codul fiscal, 2.8 MB in
 * the pack, holds 6 MB of heap, and 32 MB with its search index (measured on Node 24, 2026-12-27). So one code is
 * kept, or several smaller acts. A document larger than the limit is kept alone.
 */
export const KEPT_BYTES = 4_000_000;

/**
 * How many documents are put together at once, and how many more may wait their turn. Putting the Codul fiscal of an
 * earlier day together reads its history parts and builds a document of some 6 MB, which its first search grows to 32
 * MB: sixteen of them at once took an isolate past 128 MB (2026-12-27). So one is put together at a time, in the order
 * asked, and a call past the queue is refused at once, as busy, instead of taking the isolate down with the others.
 * Calls for a text already being put together wait for that one, and take no place of their own.
 */
export const ASSEMBLING_AT_ONCE = 1;
export const WAITING_AT_MOST = 32;
export const BUSY = `the server is putting other texts together, with ${WAITING_AT_MOST} calls waiting: retry in a few seconds`;

/** A copy checked longer ago than this says so in every answer: the check runs every night. */
export const STALE_AFTER_MS = 3 * 86_400_000;
const DAY_MS = 86_400_000;
/** Read.fetchedAt of an act whose comparison with the portal was not recorded. */
export const NEVER_CHECKED = 0;

const joined = (notes: readonly (string | undefined)[]): string | undefined => notes.filter((note) => note !== undefined).join(" ") || undefined;

export type HeldDeps = { readonly follower: Pick<Follower<Holdings>, "current" | "renew">; readonly now: () => number };

/** The calendar day in Romania, where the acts take effect. */
const dayOf = (at: number): string => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Bucharest" }).format(at);

const newestFirst = (versions: readonly Version[]): readonly Version[] => [...versions].sort((a, b) => (a.consolidatedOn < b.consolidatedOn ? 1 : a.consolidatedOn > b.consolidatedOn ? -1 : 0));

/** The consolidations of an act: the portal's list when it was recorded, else the ones held that are known to be consolidations. */
const versionsOf = (act: HeldAct): readonly Version[] => act.listed ?? datedTexts(act).map(({ date, docId }) => ({ docId, consolidatedOn: date }));

/** A held text as a document's form: a consolidation of its day, the text as published, or a text whose form is not recorded. */
const formOn = (kind: Form["kind"] | undefined, date: string): Form =>
  kind === "basic" ? { kind: "basic" } : kind === "consolidated" ? { kind: "consolidated", consolidatedOn: date } : { kind: "unrecorded", dated: date };

/** Why a text whose form is not recorded is never chosen by its day. */
const UNDATED = "is a consolidation of that day or the act as first published (or republished, which is filed under the act's own date)";

/** What is said, with a refusal by date, of the texts held that are not chosen by their day; undefined when there are none. */
const undatedOf = (act: HeldAct): string | undefined => {
  const dated = new Set(datedTexts(act).map((version) => version.date));
  const said = act.held
    .filter((version) => !dated.has(version.date))
    .map((version) => {
      const newest = version.date === act.held[0]?.date;
      const page = pageUrl(newest ? act.docId : version.docId);
      return heldForm(act, version) === "basic"
        ? `It holds the act's text as first published (or republished), filed under ${version.date}: read it without as_of (document ${act.docId}, ${page}).`
        : `It holds a text filed under ${version.date} with no record of whether it ${UNDATED}, so that text is not given for a day: read it ${newest ? "without as_of, or " : ""}on the portal, ${page}.`;
    });
  return joined([act.listed?.length === 0 ? "The portal lists no consolidation of it." : undefined, ...said]);
};

const named = (version: Version): string => `${version.consolidatedOn} (${pageUrl(version.docId)})`;
/** Some consolidations, by day and page; the first few when they are many. */
const namedAll = (versions: readonly Version[]): string => `${versions.slice(0, 5).map(named).join(", ")}${versions.length > 5 ? ` and ${versions.length - 5} more` : ""}`;

/** The consolidations the portal lists after `from`, up to and including `to`, that the copy does not hold. */
const missingBetween = (act: HeldAct, from: string, to: string): readonly Version[] => {
  const held = new Set(act.held.map((version) => version.date));
  return newestFirst(act.listed ?? []).filter((version) => version.consolidatedOn > from && version.consolidatedOn <= to && !held.has(version.consolidatedOn));
};

/** What an answer from `version` of the act, in `form`, must say of what the copy may lack. */
const notesOn = (act: HeldAct, version: HeldVersion, form: Form, own: Own | null, newestOwn: Own | null, until: string, now: number): readonly (string | undefined)[] => {
  const newest = act.held[0]?.date ?? version.date;
  const isNewest = version.date === newest;
  const skipped = missingBetween(act, version.date, until);
  const checked = act.checkedAt === null ? undefined : Date.parse(act.checkedAt);
  const days = checked === undefined ? 0 : Math.floor((now - checked) / DAY_MS);
  const loose = newestOwn === null ? undefined : newestOwn.passages.length > 0 || newestOwn.preamble !== "";
  return [
    skipped.length > 0
      ? `Text missing: the portal also lists ${skipped.length === 1 ? "the consolidation of" : "the consolidations of"} ${namedAll(skipped)}, which this copy does not hold. This answer is the text of ${version.date}, the last one held before ${skipped.length === 1 ? "it, and the changes it brought are" : "them, and the changes they brought are"} missing from it.`
      : undefined,
    act.listed === undefined ? "The portal's own list of this act's consolidations is not in this copy yet, so the consolidations held could not be checked for gaps: one between them may be missing." : undefined,
    own !== null
      ? undefined
      : isNewest
        ? "This copy has the act's numbered articles, points and annexes only: any text outside them (an enacting formula, passages between points) is not recorded yet and would be missing here."
        : loose === false
          ? undefined
          : `For this earlier ${form.kind === "consolidated" ? "consolidation" : "text"} the copy keeps the numbered articles, points and annexes. ${loose === true ? "The act also has text outside them (its preamble, passages between points or annexes without a label), which is not kept for this date" : "Any text outside them is not kept"}: read it on the portal, ${pageUrl(version.docId)}.`,
    form.kind === "unrecorded" ? `This copy files this text under ${version.date} and does not record whether it ${UNDATED}, so the text may be of a later day than that, and as_of never gives it for a day.` : undefined,
    !isNewest && version.docId === act.docId ? `The portal's page of document ${act.docId} shows the act's newest text, not the one of ${version.date} given here.` : undefined,
    act.checkedAt === null
      ? "When this act was last compared with the portal is not recorded."
      : checked !== undefined && now - checked > STALE_AFTER_MS
        ? `This copy was last compared with the portal on ${dayOf(checked)}, ${days} days ago: an amendment published since is not in it.`
        : undefined,
    version.date > dayOf(now) ? `This consolidation is dated ${version.date}, a day that has not come yet; pass as_of with today's date for the text in force today.` : undefined,
  ];
};

const PACK_WORDS: SourceWords = {
  afterNewest: (newest) => `The newest consolidation held is dated ${newest}; amendments published since may not be in it yet.`,
  neverConsolidated: ({ title }, date) => `There is no form of "${title}" as of ${date} in this copy: it holds no consolidation of it to choose by that day.`,
  beforeEarliest: ({ title }, date, { consolidatedOn, docId }) =>
    `${date} is earlier than every consolidation of "${title}": the earliest is ${consolidatedOn}, document ${docId} (${pageUrl(docId)}). Use as_of ${consolidatedOn} or later.`,
};

/** The history parts of an act, in order. */
const historyOf = (pack: DataPack, act: HeldAct): readonly { readonly name: string; readonly about: unknown }[] => {
  const found: { readonly name: string; readonly about: unknown }[] = [];
  for (let index = 0; ; index += 1) {
    const name = historyPart(act.key, index);
    const entry = pack.parts.get(name);
    if (entry === undefined) return found;
    found.push({ name, about: entry.about });
  }
};

/**
 * The units one consolidation has, in its order. The units still in force come from the newest text, the rest from the
 * history parts whose span holds the day, one part in memory at a time. A unit the order names and nothing holds is a
 * failure: the answer would be an act with a hole in it.
 */
const unitsOn = async (pack: DataPack, act: HeldAct, now: NowPart, date: string): Promise<readonly HeldUnit[]> => {
  const orders = await readPart<OrdersPart>(pack, ordersPart(act.key));
  const order = orders.orders[date];
  if (order === undefined || order.length === 0) return fail(drift(`the copy has no list of what ${act.name} held on ${date}`));
  const wanted = new Map(order.map((file, index) => [file, index]));
  const found: (HeldUnit | undefined)[] = order.map(() => undefined);
  let left = order.length;
  const take = (units: NowPart["units"]): void => {
    for (const [file, from, to, unit] of units) {
      const at = wanted.get(file);
      if (at === undefined || from > date || (to !== null && to <= date)) continue;
      if (found[at] !== undefined) fail(drift(`the copy has two texts of ${orders.files[file] ?? "a part"} of ${act.name} on ${date}`));
      found[at] = unit;
      left -= 1;
    }
  };
  take(now.units);
  for (const { name, about } of historyOf(pack, act)) {
    if (left === 0) break;
    const span = spanOf(about);
    if (span !== undefined && (span.from > date || span.to <= date)) continue;
    take((await readPart<HistoryPart>(pack, name)).units);
  }
  return found.map((unit, index) => unit ?? fail(drift(`the copy lacks ${orders.files[order[index] ?? -1] ?? "a part"} of ${act.name} as of ${date}`)));
};

/** One consolidation held, put together from the pack. */
const assemble = async ({ pack }: Holdings, act: HeldAct, version: HeldVersion, docId: number): Promise<Kept> => {
  const name = nowPart(act.key);
  const now = await readPart<NowPart>(pack, name);
  if (now.date !== act.held[0]?.date) return fail(drift(`the copy's newest text of ${act.name} is of ${now.date}, and its register says ${act.held[0]?.date ?? "nothing"}`));
  const isNewest = version.date === now.date;
  const units = isNewest ? now.units.map(([, , , unit]) => unit) : await unitsOn(pack, act, now, version.date);
  const ownName = ownPart(act.key, version.date);
  const own = isNewest ? now.own : pack.parts.has(ownName) ? (await readPart<OwnPart>(pack, ownName)).own : null;
  const doc = heldDocument({
    docId,
    title: own?.title ?? now.own?.title ?? act.title ?? `${act.name} (${act.act})`,
    // Never "consolidated" by default: a text whose form was not recorded may be the act as published, filed under its own date.
    form: formOn(own?.form ?? heldForm(act, version), version.date),
    versions: versionsOf(act),
    preamble: own?.preamble ?? "",
    divisions: own?.divisions,
    units,
    passages: own?.passages ?? [],
  });
  return {
    // Divisions drawn from the units have no names of their own: they get the newest text's, where the same division is still there.
    doc: own !== null || now.own === null ? doc : { ...doc, outline: namedAs(doc.outline, now.own.divisions) },
    own,
    newestOwn: now.own,
    // An act's consolidations differ by little, so an earlier one weighs about what the newest does.
    bytes: pack.parts.get(name)?.bytes ?? 0,
  };
};

/**
 * Runs at most `width` tasks at once and lets at most `depth` more wait, in the order they came; one past that fails at
 * once as busy (api 503, which a client retries). A slot freed goes to the first waiting.
 */
export const gateOf = (width: number, depth: number) => {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (running < width) running += 1;
    else if (waiting.length >= depth) return fail({ kind: "api", status: 503, message: BUSY });
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next === undefined) running -= 1;
      else next();
    }
  };
};

/**
 * The acts of a published copy (infra/pack.ts) as a source of documents: what makeDocuments is for the live portal.
 * Each document is read from the bucket when it is asked for and kept while there is room, the one read longest ago
 * dropped first. What the copy may lack is said in the note every answer carries.
 */
export const makeHeldDocuments = ({ follower, now }: HeldDeps): Documents => {
  const assembling = gateOf(ASSEMBLING_AT_ONCE, WAITING_AT_MOST);

  /**
   * Runs a read of the pack. A pack replaced while an isolate slept is found out by the read itself (PackReplacedError):
   * the pointer is read again and the read runs once more, on the pack that is there now.
   */
  const reading = async <T>(run: (holdings: Holdings) => Promise<T>): Promise<T> => {
    const { value } = await follower.current();
    try {
      return await run(value);
    } catch (thrown: unknown) {
      if (!(thrown instanceof PackReplacedError)) throw thrown;
    }
    const renewed = await follower.renew();
    try {
      return await run(renewed.value);
    } catch (thrown: unknown) {
      return thrown instanceof PackReplacedError ? fail({ kind: "api", status: 503, message: "the copy of the acts is being replaced" }) : Promise.reject(thrown);
    }
  };

  const kept = async (holdings: Holdings, act: HeldAct, version: HeldVersion, docId: number): Promise<Kept> => {
    const { kept: cache, loading } = holdings;
    const name = `${act.key} ${version.date} ${docId}`;
    const load = (): Promise<Kept> => {
      const started = assembling(() => assemble(holdings, act, version, docId)).finally(() => loading.delete(name));
      loading.set(name, started);
      return started;
    };
    const entry = cache.get(name) ?? (await (loading.get(name) ?? load()));
    cache.delete(name);
    cache.set(name, entry);
    let total = [...cache.values()].reduce((sum, { bytes }) => sum + bytes, 0);
    for (const [oldest, { bytes }] of cache) {
      if (total <= KEPT_BYTES || oldest === name) break;
      cache.delete(oldest);
      total -= bytes;
    }
    return entry;
  };

  /** One consolidation with what must be said of it. `until` is the last day the answer speaks for. */
  const answer = async (holdings: Holdings, act: HeldAct, version: HeldVersion, until: string, docId: number, first?: string): Promise<Read> => {
    const { doc, own, newestOwn } = await kept(holdings, act, version, docId);
    const isNewest = version.date === act.held[0]?.date;
    const loose = newestOwn === null ? undefined : newestOwn.passages.length > 0 || newestOwn.preamble !== "";
    // What was not recorded of this text: all that is no unit, unless the newest text shows the act has none of it.
    const unrecorded: readonly Unrecorded[] | undefined = own !== null || (!isNewest && loose === false) ? undefined : ["preamble", "passages"];
    const related = relatedTo(holdings.register.acts, act);
    const unheld = missingBetween(act, "", OPEN_END);
    return {
      doc,
      fetchedAt: act.checkedAt === null ? NEVER_CHECKED : Date.parse(act.checkedAt),
      note: joined([
        first,
        ...notesOn(act, version, doc.form, own, newestOwn, until, now()),
        related.length === 0 ? undefined : `Published under the same number, each a document of its own: ${related.map((other) => `${other.name} (${other.key})`).join(", ")}.`,
      ]),
      outlineNote: joined([
        own !== null
          ? undefined
          : isNewest
            ? "The divisions are drawn from where the articles, points and annexes stand: their names, and divisions that hold nothing, are not recorded yet."
            : "The divisions are drawn from where this consolidation's articles, points and annexes stand, with the names (and the act's title) of the newest one; a division that held nothing is not shown.",
        unheld.length === 0 ? undefined : `Of the consolidations listed, this copy does not hold ${unheld.length}: ${namedAll(unheld)}.`,
      ]),
      edition: act.edition,
      unrecorded,
    };
  };

  return {
    words: PACK_WORDS,
    resolve: (input) => reading(async ({ register }) => resolveHeld(register.acts, input)),
    read: (docId) =>
      reading(async (holdings) => {
        const { acts } = holdings.register;
        const place = placeOf(acts, docId);
        const { act } = place;
        const newest = act.held[0]?.date ?? "";
        if ("absent" in place) {
          const { consolidatedOn } = place.absent;
          return fail(
            notFound(
              `document ${docId} is ${act.name} (${act.act}) as consolidated on ${consolidatedOn}, which this copy does not hold. Read it on the portal, ${pageUrl(docId)}; as_of ${consolidatedOn} with "${act.key}" reads the last text held before it, without the changes it brought.`,
            ),
          );
        }
        const { version } = place;
        const older = version.date === newest ? undefined : `This is the text of ${version.date}, asked for by its own document id: the newest consolidation held is of ${newest} ("${act.key}").`;
        // The newest text answers for today, and so for every consolidation listed after it; an earlier one, for its own day.
        return await answer(holdings, act, version, version.date === newest ? OPEN_END : version.date, docId, older);
      }),
    listing: (docId) =>
      reading(async ({ register }) => {
        const { act } = placeOf(register.acts, docId);
        return { act: { docId: act.docId, title: act.title ?? `${act.name} (${act.act})`, versions: versionsOf(act) }, undated: undatedOf(act) };
      }),
    at: (listing, chosen) =>
      reading(async (holdings) => {
        const { act } = placeOf(holdings.register.acts, listing.act.docId);
        // By its day, never by its id: consolidations were recorded under the act's base id, whose page is the newest text.
        // The text of that very day, else the last consolidation before it: never a text whose day may be the act's own date.
        const dated = datedTexts(act);
        const version = act.held.find((held) => held.date === chosen.consolidatedOn) ?? dated.find((held) => held.date <= chosen.consolidatedOn);
        if (version === undefined) {
          return fail(
            notFound(
              joined([
                `the consolidation of ${act.name} (${act.act}) in force then is of ${chosen.consolidatedOn}, which this copy does not hold, nor any consolidation before it: the earliest held is of ${dated.at(-1)?.date ?? "no day"}. Read it on the portal: ${pageUrl(chosen.docId)}.`,
                undatedOf(act),
              ]) ?? "",
            ),
          );
        }
        return await answer(holdings, act, version, chosen.consolidatedOn, version.date === act.held[0]?.date ? act.docId : version.docId);
      }),
  };
};

/** The copy itself, for the tools that answer about it. */
export const makeHeldCopy = ({ follower, now }: HeldDeps): HeldCopyPort => ({
  now,
  staleAfterMs: STALE_AFTER_MS,
  copy: async () => {
    const { value, pointer, stale } = await follower.current();
    return { acts: value.register.acts, dataset: String(pointer.source["dataset"] ?? "of the portal"), revision: value.register.revision, builtAt: pointer.built_at, stale };
  },
});
