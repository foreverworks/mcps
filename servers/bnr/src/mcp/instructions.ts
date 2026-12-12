/** What the server tells a client at initialize, on Node (index.ts) and on Workers (worker.ts) alike. */
export const INSTRUCTIONS =
  "The National Bank of Romania's reference exchange rates (RON per unit of a currency), read from BNR's own XML: the rate in force" +
  " on a day, conversions to and from RON, every fixing in a window, and the yearly average ANAF uses in the D212. Rates are exact " +
  "text: never round them again.";
