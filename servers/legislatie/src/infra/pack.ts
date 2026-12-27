import type { DataPack } from "@foreverworks/mcp-kit/worker";

import type { HeldAct } from "../domain/heldActs.js";
import type { HeldUnit, Passage } from "../domain/held.js";
import type { Division, Form } from "../domain/types.js";

/**
 * The published copy of the acts as one object a Worker reads by parts (mcp-kit, dataPack.ts): what a scheduled job
 * builds from the dataset (scripts/build-data.ts) and infra/heldDocuments.ts answers from. Each part is JSON.
 *
 * - `acts`: the register, read when the pack is opened: every act, its consolidations and their document ids.
 * - `<key>/now`: the newest consolidation held, whole: its units with the day each came into force, and what the act
 *   has besides them (title, preamble, divisions, passages, the portal's list of its consolidations).
 * - `<key>/orders`: for every consolidation held, the units it has, in the act's order.
 * - `<key>/h0`, `h1`, ...: the units no longer in force, the last replaced first, at most HISTORY_BLOCK_BYTES of them
 *   a part. Its catalog entry says the days it spans, so a reader takes only the parts that can hold what it wants.
 * - `<key>/own/<date>`: what an older consolidation has besides its units, for those it was recorded for.
 *
 * A code is a few MB in force and several times that with its history, which never has to be in memory at once.
 */
export const PACK_FORMAT = "legislatie/1";

export const ACTS_PART = "acts";
export const nowPart = (key: string): string => `${key}/now`;
export const ordersPart = (key: string): string => `${key}/orders`;
export const historyPart = (key: string, index: number): string => `${key}/h${index}`;
export const ownPart = (key: string, date: string): string => `${key}/own/${date}`;

/** What a consolidation has besides its units, as its page had it. */
export type Own = {
  readonly title: string;
  readonly form: Form["kind"];
  readonly preamble: string;
  readonly divisions: readonly Division[];
  readonly passages: readonly Passage[];
};

/** The `acts` part. `revision` is the dataset's own revision the pack was built from. */
export type Register = { readonly part: typeof ACTS_PART; readonly format: typeof PACK_FORMAT; readonly revision: string; readonly acts: readonly HeldAct[] };

/** A unit's version: the index of its file in `orders`' table, the day it came into force, the day it stopped (null: it has not), and the unit. */
export type UnitVersion = readonly [file: number, from: string, to: string | null, unit: HeldUnit];

export type NowPart = { readonly part: string; readonly date: string; readonly own: Own | null; readonly units: readonly UnitVersion[] };
export type OrdersPart = { readonly part: string; readonly files: readonly string[]; readonly orders: Readonly<Record<string, readonly number[]>> };
export type HistoryPart = { readonly part: string; readonly units: readonly UnitVersion[] };
export type OwnPart = { readonly part: string; readonly own: Own };

/** The end of a unit that has not stopped being in force, in a span: later than any day. */
export const OPEN_END = "9999-12-31";

/** What the catalog says of a history part: no unit in it was in force before `from`, nor on `to` or after. */
export type Span = { readonly from: string; readonly to: string };

export const spanOf = (about: unknown): Span | undefined => {
  const span = about as Partial<Span> | undefined;
  return typeof span?.from === "string" && typeof span.to === "string" ? { from: span.from, to: span.to } : undefined;
};

/** One part of the pack, parsed; a part that is not the one asked for is a failure. */
export const readPart = async <T extends { readonly part: string }>(pack: DataPack, name: string): Promise<T> => {
  const value = JSON.parse(new TextDecoder().decode(await pack.read(name))) as T;
  if (value.part !== name) throw new Error(`part "${name}" of the pack is "${String(value.part)}"`);
  return value;
};
