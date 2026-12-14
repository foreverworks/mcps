import { sameAs, type SourceKind } from "./kind.js";

const ACT = /^[A-Za-z0-9._-]{1,100}$/u;
const UNIT = /^[^\s#]{1,300}$/u;

/**
 * One unit (an article, a point, an annex) of a Romanian legal act as the Portal Legislativ consolidates it. The
 * act is a stable identifier, the same across consolidations; each consolidation is a version, valid from the
 * day it took effect to the day the next one did.
 */
export const LEGISLATIE: SourceKind = {
  name: "legislatie",
  reference: "legislatie:<act>/<unit>",
  parse: (identity) => {
    const slash = identity.indexOf("/");
    if (slash <= 0) return { ok: false, error: "an act, then / and the unit" };
    const act = identity.slice(0, slash);
    const unit = identity.slice(slash + 1);
    if (!ACT.test(act)) return { ok: false, error: `"${act}" is not an act identifier: letters, digits, '.', '-' and '_'` };
    if (!UNIT.test(unit)) return { ok: false, error: "the unit has no white space or #" };
    return { ok: true, parts: { act, unit } };
  },
  format: (parts) => `legislatie:${parts["act"] ?? ""}/${parts["unit"] ?? ""}`,
  versioning: "intervals",
  version: "the consolidation's date",
  versionType: "date",
  versionField: "consolidated",
  fields: {
    act: { type: "string", required: true },
    unit: { type: "string", required: true },
    title: { type: "string", required: false },
    consolidated: { type: "date", required: true },
    url: { type: "string", required: true },
  },
  recency: "consolidated",
  agrees: sameAs([
    ["act", (p) => p["act"] ?? ""],
    ["unit", (p) => p["unit"] ?? ""],
  ]),
  original: (_parts, meta) => (typeof meta["url"] === "string" ? { url: meta["url"] } : undefined),
  staleAfterDays: 3,
};
