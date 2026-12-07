/**
 * bnr as a library: BNR's reference rates read the way the server reads them,
 * for a service that converts amounts itself instead of asking a server. The
 * same adapter (curs.bnr.ro's XML, with its caching) and the same rules as the
 * tools: the rate in force on a day is BNR's fixing of that day or of the last
 * banking day before it, and every rate is BNR's exact text.
 *
 * This is a second composition root (the first is composition.ts). It reads no
 * environment and touches no file; each client keeps its own cache, so a
 * process holds one client and shares it. Nothing here is reached by the MCP
 * server; the server's tools keep their own wiring.
 */
import { buildDeps } from "./composition.js";
import { checkedDate } from "./domain/dates.js";
import { currencyOf, fixingInForceOn, inForceOn, today } from "./app/usecases/fixings.js";
import type { BnrOptions } from "./infra/bnr.js";

export { asAppError, type AppError } from "./domain/errors.js";
export type { Fixing, Rate } from "./domain/rates.js";
export { BNR_BASE, type BnrOptions } from "./infra/bnr.js";
export { BNR_TIME_ZONE } from "./composition.js";

/** One currency's rate in force on a day: RON for `multiplier` units, and the day BNR published it. */
export type RateInForce = {
  readonly currency: string;
  readonly date: string;
  /** BNR's exact text, RON for `multiplier` units (four decimals). */
  readonly rate: string;
  /** 1 for most currencies, 100 for HUF, JPY, KRW and a few others. */
  readonly multiplier: number;
  /** The fixing's own date: `date` itself, or the last banking day before it. */
  readonly publishedOn: string;
};

export type RatesClientOptions = BnrOptions & {
  /** Milliseconds since the epoch; a test hands in its own. "Today" is the Bucharest date of it. */
  readonly now?: () => number;
};

/**
 * A client for BNR's rates. Both reads take a calendar date (YYYY-MM-DD) no
 * later than today in Bucharest and fail with the server's tagged errors
 * (`asAppError`): `input` for a bad date or currency, `not_found` when BNR has
 * no rate, `api` or `drift` when BNR answered something else.
 */
export const makeRatesClient = (options: RatesClientOptions = {}) => {
  const deps = buildDeps(options);
  return {
    /** The rate of `currency` in force on `date`. */
    rateOn: async (currency: string, date: string): Promise<RateInForce> => {
      const code = currencyOf(currency);
      const day = checkedDate(date, today(deps));
      const found = await inForceOn(deps, code, day);
      return { currency: code, date: day, rate: found.rate.value, multiplier: found.rate.multiplier, publishedOn: found.fixing.date };
    },
    /** Every rate of the fixing in force on `date`: one read answers any currency of that day. */
    fixingOn: async (date: string) => fixingInForceOn(deps, checkedDate(date, today(deps))),
  };
};

export type RatesClient = ReturnType<typeof makeRatesClient>;
