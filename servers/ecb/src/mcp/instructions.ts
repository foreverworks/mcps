/** What the server tells a client at initialize, on Node (index.ts) and on Workers (worker.ts) alike. */
export const INSTRUCTIONS =
  "The European Central Bank's euro foreign exchange reference rates (units of a currency per 1 EUR), read from the ECB's own XML: the rate in force" +
  " on a day since 1999, every currency or a window of fixings, and exact conversions between any two currencies, cross rates through the euro" +
  " included. A day without a fixing takes the last working day's, and every answer names the fixing's date. Rates are exact text: never round them again.";
