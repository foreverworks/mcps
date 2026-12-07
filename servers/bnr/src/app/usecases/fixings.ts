import { dateIn, FIRST_YEAR } from "../../domain/dates.js";
import { asAppError, fail, inputError, notFound } from "../../domain/errors.js";
import { type Fixing, fixingOn, inForce, type Rate } from "../../domain/rates.js";
import type { Deps } from "../ports.js";

/** What every rate tool shares: the currency code, today in Bucharest, a year's fixings, the rate in force on a day. */

export const currencyOf = (text: string): string => {
  const c = text.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(c) ? c : fail(inputError(`currency is an ISO 4217 code like EUR or USD (XAU for gold, XDR for SDR), not "${text}"`));
};

export const today = (deps: Deps): string => dateIn(deps.timeZone, deps.now());

export const yearOf = (deps: Deps, year: number): Promise<readonly Fixing[]> =>
  deps.rates.year(year, year >= Number(today(deps).slice(0, 4))).then((d) => d.fixings);

export const currenciesIn = (fixings: readonly Fixing[]): readonly string[] => [...new Set(fixings.flatMap((f) => Object.keys(f.rates)))].sort();

/**
 * The current year's fixings so far. BNR creates a year's file with its first
 * fixing, so in the first days of January the file does not exist yet: that
 * year has no fixings so far, which is not a failure. A past year's missing
 * file stays one.
 */
const yearSoFar = (deps: Deps, year: number): Promise<readonly Fixing[]> =>
  yearOf(deps, year).catch((thrown: unknown) =>
    year >= Number(today(deps).slice(0, 4)) && asAppError(thrown)?.kind === "not_found" ? [] : Promise.reject(thrown),
  );

/**
 * The rate in force on `date`: BNR's fixing of that day, or of the last
 * banking day before it; the first days of January take December's, even
 * before the new year's file exists.
 */
export const inForceOn = async (deps: Deps, currency: string, date: string): Promise<{ readonly fixing: Fixing; readonly rate: Rate }> => {
  const year = Number(date.slice(0, 4));
  if (year < FIRST_YEAR) return fail(notFound(`BNR's XML series start in ${FIRST_YEAR}; there is no ${currency} rate on or before ${date}`));
  let fixings = await yearSoFar(deps, year);
  let found = inForce(fixings, currency, date);
  if (found === undefined && year > FIRST_YEAR) {
    fixings = await yearOf(deps, year - 1);
    found = inForce(fixings, currency, date);
  }
  if (found === undefined) {
    const known = currenciesIn(fixings);
    return fail(notFound(known.includes(currency) ? `BNR published no ${currency} rate on or before ${date}` : `BNR publishes no ${currency} rate here; it publishes ${known.join(", ")}`));
  }
  return found;
};

/**
 * The fixing in force on `date`, whatever the currency: BNR's publication of
 * that day, or of the last banking day before it, with every rate it holds;
 * the first days of January take December's.
 */
export const fixingInForceOn = async (deps: Deps, date: string): Promise<Fixing> => {
  const year = Number(date.slice(0, 4));
  if (year < FIRST_YEAR) return fail(notFound(`BNR's XML series start in ${FIRST_YEAR}; there is no fixing on or before ${date}`));
  const found = fixingOn(await yearSoFar(deps, year), date) ?? (year > FIRST_YEAR ? fixingOn(await yearOf(deps, year - 1), date) : undefined);
  return found ?? fail(notFound(`BNR published no fixing on or before ${date}`));
};

/** Said when today's rate was asked for and BNR's fixing of the day is not out. */
export const pendingNote = (date: string, now: string, publishedOn: string): { readonly note?: string } =>
  date === now && publishedOn !== now ? { note: `BNR publishes the day's rate around 13:00 Bucharest; ${now}'s is not out yet or there is none (a weekend or holiday)` } : {};
