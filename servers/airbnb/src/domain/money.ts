/**
 * Prices arrive as display text in the page's locale, which this server pins
 * to English ("€1,184.00", "$96", "RON 1,250"). An amount is kept as exact
 * decimal text, never a number: money never touches a float.
 */
export type Price = {
  /** The amount as exact decimal text, digits and an optional point: "1184.00". */
  readonly amount: string;
  /** Airbnb's own text, for showing as it is: "€1,184.00". */
  readonly text: string;
};

/** The first amount in an English display text: "€1,184.00 total" is 1184.00. Thousands commas are dropped. */
export const priceOf = (display: string | undefined): Price | undefined => {
  if (display === undefined) return undefined;
  const match = /(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?/.exec(display);
  if (match?.[1] === undefined) return undefined;
  return { amount: `${match[1].replaceAll(",", "")}${match[2] ?? ""}`, text: display.trim() };
};
