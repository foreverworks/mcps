/**
 * robots.txt, read the way RFC 9309 says: the group for our product token if
 * there is one, else the `*` group; among its rules the longest match wins, and
 * Allow wins a tie. `*` matches any run of characters and a final `$` anchors
 * the end. This server checks every page it fetches against Airbnb's file.
 */
export type RobotsRule = { readonly allow: boolean; readonly pattern: string };
export type Robots = { readonly rules: readonly RobotsRule[] };

/**
 * Whether a body is a robots file at all: some line starts with a directive,
 * and it is not an HTML page. A 200 answer that is neither (a country handoff
 * stub, a challenge page) says nothing about what is allowed.
 */
export const looksLikeRobots = (body: string): boolean => !/<\s*(?:!doctype|html|head|body|script)\b/i.test(body) && /^\s*(?:user-agent|allow|disallow)\s*:/im.test(body);

/** The rules that apply to `token` (our User-Agent's product name), or to every crawler. */
export const parseRobots = (body: string, token: string): Robots => {
  type Group = { agents: string[]; rules: RobotsRule[] };
  const groups: Group[] = [];
  let current: Group | undefined;
  let lastWasAgent = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (current === undefined || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (current === undefined || (key !== "allow" && key !== "disallow")) continue;
    // An empty Disallow allows everything: it adds no rule.
    if (value !== "") current.rules.push({ allow: key === "allow", pattern: value });
  }
  const mine = groups.filter((g) => g.agents.includes(token.toLowerCase()));
  const chosen = mine.length > 0 ? mine : groups.filter((g) => g.agents.includes("*"));
  return { rules: chosen.flatMap((g) => g.rules) };
};

const matcherOf = (pattern: string): RegExp => {
  const anchored = pattern.endsWith("$");
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}${anchored ? "$" : ""}`);
};

/** Whether a path with its query ("/s/Lisbon/homes?adults=2") may be fetched. */
export const allows = (robots: Robots, pathAndQuery: string): { readonly allowed: boolean; readonly rule: string | undefined } => {
  let best: RobotsRule | undefined;
  for (const rule of robots.rules) {
    if (!matcherOf(rule.pattern).test(pathAndQuery)) continue;
    if (best === undefined || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow)) best = rule;
  }
  return { allowed: best === undefined || best.allow, rule: best === undefined ? undefined : `${best.allow ? "Allow" : "Disallow"}: ${best.pattern}` };
};
