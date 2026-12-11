import { isIsoDate } from "@foreverworks/mcp-kit";

import { fail, inputError } from "./errors.js";
import type { Version } from "./types.js";

/** The consolidation in force on `date`: the newest one consolidated on or before it; undefined when every one is later. */
export const versionOn = (versions: readonly Version[], date: string): Version | undefined => {
  if (!isIsoDate(date)) fail(inputError(`the date must be a calendar date, YYYY-MM-DD, not "${date}"`));
  let best: Version | undefined;
  for (const version of versions) {
    if (version.consolidatedOn > date) continue;
    if (best === undefined || version.consolidatedOn > best.consolidatedOn) best = version;
  }
  return best;
};
