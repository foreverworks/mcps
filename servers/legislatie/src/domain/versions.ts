// CONTRACT STUB, owned by the parser slice: keep every exported name and signature.
import type { Version } from "./types.js";

/** The consolidation in force on `date`: the newest one consolidated on or before it; undefined when every one is later. */
export const versionOn = (versions: readonly Version[], date: string): Version | undefined => {
  void versions;
  void date;
  throw new Error("not implemented");
};
