import { fold } from "./text.js";

/**
 * The indicators of a Romanian annual financial statement, as the Ministry of
 * Finance publishes them and ANAF's balance-sheet service returns them: a
 * code (I1, I2, ...) and a Romanian label per value, in whole lei.
 *
 * The codes move between years and filer types: turnover is I12 in a 2015
 * abridged balance sheet and I13 in a 2025 one, after "Patrimoniul regiei"
 * was added. So an indicator is known by its label, and each label is matched
 * to a stable English key here. Filer types whose statements have other
 * headings (non-profits, insurers, banks) keep their own labels and match only
 * where a heading is the same.
 *
 * Money stays exact: values are the publisher's integer text, and every sum or
 * difference is a bigint. Pure.
 */

export type IndicatorKey =
  | "fixed_assets"
  | "current_assets"
  | "inventories"
  | "receivables"
  | "cash"
  | "prepaid_expenses"
  | "debts"
  | "deferred_income"
  | "provisions"
  | "equity"
  | "subscribed_capital"
  | "state_patrimony"
  | "public_patrimony"
  | "turnover"
  | "total_revenue"
  | "total_expenses"
  | "gross_profit"
  | "gross_loss"
  | "net_profit"
  | "net_loss"
  | "employees";

/** Each key, its English name and the folded Romanian labels it is published under. */
export const INDICATORS: readonly { readonly key: IndicatorKey; readonly name: string; readonly label: RegExp }[] = [
  { key: "fixed_assets", name: "Fixed assets", label: /^active imobilizate/ },
  { key: "current_assets", name: "Current assets", label: /^active circulante/ },
  { key: "inventories", name: "Inventories", label: /^stocuri/ },
  { key: "receivables", name: "Receivables", label: /^creante/ },
  { key: "cash", name: "Cash and bank accounts", label: /^casa si conturi/ },
  { key: "prepaid_expenses", name: "Prepaid expenses", label: /^cheltuieli in avans/ },
  { key: "debts", name: "Debts", label: /^datorii/ },
  { key: "deferred_income", name: "Deferred income", label: /^venituri in avans/ },
  { key: "provisions", name: "Provisions", label: /^provizioane/ },
  { key: "equity", name: "Equity", label: /^capitaluri\s*-?\s*total/ },
  { key: "subscribed_capital", name: "Subscribed paid-in capital", label: /^capital( subscris)?( varsat)?$/ },
  { key: "state_patrimony", name: "State-owned company patrimony", label: /^patrimoniul regiei/ },
  { key: "public_patrimony", name: "Public patrimony", label: /^patrimoniul public/ },
  { key: "turnover", name: "Net turnover", label: /^cifra (de )?afaceri/ },
  { key: "total_revenue", name: "Total revenue", label: /^venituri totale/ },
  { key: "total_expenses", name: "Total expenses", label: /^cheltuieli totale/ },
  { key: "gross_profit", name: "Gross profit", label: /^profit(ul)? brut/ },
  { key: "gross_loss", name: "Gross loss", label: /^pierdere(a)? bruta/ },
  { key: "net_profit", name: "Net profit", label: /^profit(ul)? net/ },
  { key: "net_loss", name: "Net loss", label: /^pierdere(a)? neta/ },
  { key: "employees", name: "Average number of employees", label: /^numar(ul)? mediu (de )?salariati/ },
];

const NAME = new Map(INDICATORS.map((i) => [i.key, i.name]));
export const indicatorName = (key: IndicatorKey): string => NAME.get(key) ?? key;

/** A label with its trailing ", din care:" and odd spacing gone, for reading. */
export const cleanLabel = (label: string): string =>
  label
    .replace(/[,\s]*din care:?\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The key of each code, from the labels in the file's own order. A label
 * matches the first key that is still free. One quirk is handled by position:
 * the 2012 to 2016 abridged statements label gross loss "Pierdere neta" as well,
 * so a net loss label that comes before net profit is the gross loss.
 */
export const keysOf = (labels: readonly { readonly code: string; readonly label: string }[]): ReadonlyMap<string, IndicatorKey> => {
  const out = new Map<string, IndicatorKey>();
  const taken = new Set<IndicatorKey>();
  for (const { code, label } of labels) {
    // Some filers' lists number their headings ("A. Active imobilizate - total", "II. Plasamente"): the number is not the name.
    const folded = fold(cleanLabel(label)).replace(/^(?:[a-z]{1,4}|\d{1,2})[.)] +/, "");
    const match = INDICATORS.find((i) => !taken.has(i.key) && i.label.test(folded));
    if (match === undefined) continue;
    const key = match.key === "net_loss" && !taken.has("net_profit") && taken.has("gross_profit") && !taken.has("gross_loss") ? "gross_loss" : match.key;
    taken.add(key);
    out.set(code, key);
  }
  return out;
};

/** The publisher's text for a whole number, or undefined: blank cells are "not reported", never zero. */
export const integerText = (text: string | undefined): string | undefined => {
  const t = text?.trim() ?? "";
  if (!/^-?\d{1,18}$/.test(t)) return undefined;
  const n = BigInt(t);
  return n.toString();
};

/** One year's values by key, exact text. */
export type KeyedValues = Readonly<Partial<Record<IndicatorKey, string>>>;

/** Net result: net profit, or minus the net loss; undefined when neither is reported. */
export const netResult = (v: KeyedValues): string | undefined => {
  if (v.net_profit === undefined && v.net_loss === undefined) return undefined;
  return (BigInt(v.net_profit ?? "0") - BigInt(v.net_loss ?? "0")).toString();
};

export type Change = {
  /** The difference, exact. */
  readonly change: string;
  /** The difference as a share of last year's absolute value, one decimal, "12.5"; absent when last year was 0. */
  readonly percent?: string;
};

/** This year's value against last year's: the exact difference, and the percentage rounded half away from zero. */
export const changeOf = (current: string, previous: string): Change => {
  const cur = BigInt(current);
  const prev = BigInt(previous);
  const diff = cur - prev;
  if (prev === 0n) return { change: diff.toString() };
  const base = prev < 0n ? -prev : prev;
  // Tenths of a percent, rounded half away from zero: (diff * 1000 + base / 2) / base for a positive diff.
  const scaled = diff * 1000n;
  const tenths = scaled >= 0n ? (scaled + base / 2n) / base : -((-scaled + base / 2n) / base);
  const sign = tenths < 0n ? "-" : "";
  const abs = tenths < 0n ? -tenths : tenths;
  return { change: diff.toString(), percent: `${sign}${abs / 10n}.${abs % 10n}` };
};
