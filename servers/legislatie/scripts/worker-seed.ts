/**
 * What the Worker smoke (scripts/workers-smoke.ts) puts in the bucket before it runs legislatie: a pack of the test
 * fixtures' acts (test/heldFixture.ts), built as the scheduled job builds it, in the blue slot, with the pointer that
 * names it.
 */
import { ACTS, packed, rowsOf } from "../test/heldFixture.js";

export type Seed = { readonly r2: Readonly<Record<string, Uint8Array>> };

export const seed = async (): Promise<Seed> => {
  const key = "legislatie/blue.json.gz";
  const { stored, pointerText } = packed(rowsOf(ACTS), key);
  return { r2: { [key]: stored, "legislatie/current.json": new TextEncoder().encode(pointerText) } };
};
