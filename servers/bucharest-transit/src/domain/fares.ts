import type { Fares, FareTransferRule } from "./feed.js";

/**
 * The fare of a journey, from the feed's GTFS Fares v2 tables and nothing
 * else: leg groups per network (fare_leg_rules), the products each group
 * sells (fare_products), and which groups a ticket carries over to and for
 * how long (fare_transfer_rules). Groups linked by transfer rules form a
 * family, one kind of ticket: in Bucharest a metro ride, a surface ride
 * valid 90 minutes, or an integrated ride valid 120 minutes on both.
 *
 * A journey is covered from its first ride on: each ticket is the family
 * that covers the most rides from there, the cheaper on a tie, and the next
 * ride the ticket cannot cover starts another. Amounts stay exact: integer
 * bani, written back as decimal text. Pure.
 */

export type FareRide = { readonly network: string; readonly departs: number; readonly arrives: number };

export type Ticket = {
  readonly product: string;
  readonly amount: string;
  readonly currency: string;
  /** 1-based positions among the journey's rides. */
  readonly rides: readonly number[];
  /** How long the ticket carries over to another ride, when the feed limits it. */
  readonly validMinutes: number | undefined;
  /** Where the ticket can be bought or held: contactless bank card, a transport card. */
  readonly media: readonly string[];
};

export type FareQuote = { readonly total: string; readonly currency: string; readonly tickets: readonly Ticket[] };

const bani = (amount: string): number => {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(amount.trim());
  return m === null ? Number.NaN : Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
};
const lei = (value: number): string => `${Math.floor(value / 100)}.${String(value % 100).padStart(2, "0")}`;

/** Families: connected components of the transfer-rule graph between leg groups. */
const familiesOf = (fares: Fares): readonly (readonly string[])[] => {
  const groups = [...new Set(fares.legRules.map((r) => r.group))];
  const parent = new Map(groups.map((g) => [g, g]));
  const root = (g: string): string => {
    let r = g;
    while (parent.get(r) !== r) r = parent.get(r) ?? r;
    return r;
  };
  for (const t of fares.transferRules) if (parent.has(t.from) && parent.has(t.to)) parent.set(root(t.from), root(t.to));
  const by = new Map<string, string[]>();
  for (const g of groups) {
    const list = by.get(root(g));
    if (list === undefined) by.set(root(g), [g]);
    else list.push(g);
  }
  return [...by.values()];
};

const withinLimit = (rule: FareTransferRule, first: FareRide, previous: FareRide, next: FareRide): boolean => {
  if (rule.durationLimit === undefined) return true;
  const start = rule.durationLimitType === 2 || rule.durationLimitType === 3 ? previous.arrives : first.departs;
  const end = rule.durationLimitType === 0 || rule.durationLimitType === 3 || rule.durationLimitType === undefined ? next.arrives : next.departs;
  return end - start <= rule.durationLimit;
};

export const fareOf = (fares: Fares, rides: readonly FareRide[]): FareQuote | undefined => {
  if (rides.length === 0 || fares.legRules.length === 0) return undefined;
  const families = familiesOf(fares);
  const groupFor = (family: readonly string[], network: string): string | undefined => family.find((g) => fares.legRules.some((r) => r.group === g && r.network === network));
  const cheapest = (family: readonly string[]): { name: string; amount: number; currency: string; media: string[] } | undefined => {
    const products = fares.products.filter((p) => fares.legRules.some((r) => family.includes(r.group) && r.product === p.id) && !Number.isNaN(bani(p.amount)));
    const low = products.reduce<(typeof products)[number] | undefined>((a, p) => (a === undefined || bani(p.amount) < bani(a.amount) ? p : a), undefined);
    if (low === undefined) return undefined;
    const same = products.filter((p) => p.name === low.name && bani(p.amount) === bani(low.amount));
    return { name: low.name, amount: bani(low.amount), currency: low.currency, media: [...new Set(same.map((p) => fares.media.find((m) => m.id === p.media)?.name ?? p.media))] };
  };

  const tickets: Ticket[] = [];
  let i = 0;
  while (i < rides.length) {
    const first = rides[i];
    if (first === undefined) break;
    let chosen: { family: readonly string[]; end: number; product: NonNullable<ReturnType<typeof cheapest>>; limit: number | undefined } | undefined;
    for (const family of families) {
      let group = groupFor(family, first.network);
      const product = cheapest(family);
      if (group === undefined || product === undefined) continue;
      let end = i + 1;
      let limit: number | undefined;
      let transfers = 0;
      while (end < rides.length) {
        const next = rides[end];
        const previous = rides[end - 1];
        const to = next === undefined ? undefined : groupFor(family, next.network);
        const from = group;
        const rule = fares.transferRules.find((r) => r.from === from && r.to === to);
        if (next === undefined || previous === undefined || to === undefined || rule === undefined || !withinLimit(rule, first, previous, next)) break;
        if (rule.transferCount !== -1 && transfers >= (rule.transferCount ?? 1)) break;
        if (rule.durationLimit !== undefined) limit = Math.max(limit ?? 0, rule.durationLimit);
        transfers += 1;
        group = to;
        end += 1;
      }
      // The ticket's own limit even when this journey makes no transfer with it.
      limit ??= fares.transferRules.filter((r) => family.includes(r.from) && r.durationLimit !== undefined).reduce<number | undefined>((a, r) => Math.max(a ?? 0, r.durationLimit ?? 0), undefined);
      if (chosen === undefined || end > chosen.end || (end === chosen.end && product.amount < chosen.product.amount)) chosen = { family, end, product, limit };
    }
    if (chosen === undefined) return undefined;
    tickets.push({
      product: chosen.product.name,
      amount: lei(chosen.product.amount),
      currency: chosen.product.currency,
      rides: Array.from({ length: chosen.end - i }, (_, k) => i + k + 1),
      validMinutes: chosen.limit === undefined ? undefined : Math.round(chosen.limit / 60),
      media: chosen.product.media,
    });
    i = chosen.end;
  }
  const currency = tickets[0]?.currency ?? "";
  return { total: lei(tickets.reduce((a, t) => a + bani(t.amount), 0)), currency, tickets };
};
