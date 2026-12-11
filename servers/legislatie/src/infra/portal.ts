// CONTRACT STUB, owned by the portal slice: keep every exported name and signature.
import type { PortalPort } from "../app/ports.js";

/** What the portal adapter takes besides the clock; the portal slice defines the fields. */
export type PortalOptions = { readonly fetch?: typeof globalThis.fetch };

export const makePortal = (now: () => number, options: PortalOptions = {}): PortalPort => {
  void now;
  void options;
  throw new Error("not implemented");
};
