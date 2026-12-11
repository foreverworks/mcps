// CONTRACT STUB, owned by the portal slice: keep every exported name and signature.

/** A code people name rather than number: its names and its base document id on the portal. */
export type Code = {
  /** Stable key: "cod-fiscal". */
  readonly key: string;
  /** The code's name: "Codul fiscal". */
  readonly name: string;
  /** The act that carries it: "Legea nr. 227/2015". */
  readonly act: string;
  /** Every way people name it, folded (lower case, no diacritics). */
  readonly aliases: readonly string[];
  /** The base document id: its page always serves the latest consolidation. */
  readonly docId: number;
};

export const CODES: readonly Code[] = [];

/** A code's key or alias, a document id ("171282") or a portal URL, as a document id; fails with an input error otherwise. */
export const resolveAct = (input: string): number => {
  void input;
  throw new Error("not implemented");
};
