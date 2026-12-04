/**
 * Prices arrive as display text in the page's locale, which this server pins
 * to English ("€1,184.00", "$96", "RON 1,250"). An amount is kept as exact
 * decimal text, never a number: money never touches a float.
 */
export type Price = {
  /** The amount as exact decimal text, an optional minus, digits and an optional point: "1184.00", "-10.00". */
  readonly amount: string;
  /** Airbnb's own text, for showing as it is: "€1,184.00". */
  readonly text: string;
};

const NUMBER = /(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?/g;
/**
 * Currencies Airbnb shows as a word or letters rather than a symbol or code:
 * "lei" (RON), "kr" (SEK, NOK, DKK), "zł" (PLN), "Kč" (CZK), "Ft" (HUF),
 * "лв" (BGN), "Rs" (INR, PKR), "Rp" (IDR), "RM" (MYR). Case matters ("Ft" is
 * forint, "ft" is feet), and a word counts only when no letter touches it, so
 * "nights" or "x" never read as a currency.
 */
const WORD_SYMBOLS = ["lei", "Lei", "kr", "Kr", "zł", "Kč", "Ft", "лв", "Rs", "Rp", "RM"];
/** A currency symbol, a word symbol or a three-letter code standing alone: "€", "CA$", "lei", "RON". */
const CURRENCY = String.raw`(?:\p{Sc}+|(?<!\p{L})(?:${WORD_SYMBOLS.join("|")})\.?(?!\p{L})|(?<![A-Za-z])[A-Z]{3}(?![A-Za-z]))`;
/** Space, no-break space (U+00A0) and narrow no-break space (U+202F) between a currency and its amount. */
const GAP = String.raw`[\s\u00A0\u202F]*`;
const BEFORE_NUMBER = new RegExp(`${CURRENCY}${GAP}[-−]?$`, "u");
const AFTER_NUMBER = new RegExp(`^${GAP}${CURRENCY}`, "u");
/** A minus or an opening parenthesis stuck to the amount (or to its currency): "-€10", "−10", "(€10.00)". */
const NEGATIVE = new RegExp(`(?<![\\p{L}\\p{N}])(?:[-−]|\\()(?:${CURRENCY}${GAP})?$|(?<![\\p{L}\\p{N}])${CURRENCY}${GAP}[-−]$`, "u");

/**
 * The first amount in an English display text that has a currency symbol or
 * code next to it: "€1,184.00 total" is 1184.00, "-€10.00" and "(€10.00)" are
 * -10.00, "5 nights" is no price. Thousands commas are dropped.
 */
export const priceOf = (display: string | undefined): Price | undefined => {
  if (display === undefined) return undefined;
  for (const match of display.matchAll(NUMBER)) {
    const start = match.index;
    const before = display.slice(0, start);
    const after = display.slice(start + match[0].length);
    if (!BEFORE_NUMBER.test(before) && !AFTER_NUMBER.test(after)) continue;
    const digits = `${match[1]?.replaceAll(",", "") ?? ""}${match[2] ?? ""}`;
    const negative = NEGATIVE.test(before) && /[1-9]/.test(digits);
    return { amount: `${negative ? "-" : ""}${digits}`, text: display.trim() };
  }
  return undefined;
};
