import type { ToolPolicy } from "@foreverworks/mcp-kit";

import type { ToolSpec } from "../app/ports.js";
import { policyFor } from "./policy.js";

/**
 * PORKBUN_CONFIRM_WRITES: whether the changes that are not money (DNS
 * records, nameservers, glue and DNSSEC records, forwards, hosting files,
 * webhooks, Cloudflare records, transfer preparation, verification codes) are
 * confirmed with the user, exactly as a purchase is (MCP_CONFIRM says how: the
 * client, the server by elicitation, or an approval service). Off by default:
 * a client that allows this server then runs them unasked, as before.
 *
 * It only ever adds a confirmation, and only to `write` tools. There is no
 * setting here that removes one from a `money` tool.
 */

export const CONFIRM_WRITES_VARIABLE = "PORKBUN_CONFIRM_WRITES";

const ON = ["true", "1", "on"] as const;
const OFF = ["false", "0", "off"] as const;

/**
 * The setting from the environment: unset or blank is off; `true`, `1` and
 * `on` turn it on, `false`, `0` and `off` leave it off, in any case. Anything
 * else (a typo that would silently leave writes unconfirmed) throws, which
 * stops the server at startup with the accepted values.
 */
export const confirmWritesFrom = (env: NodeJS.ProcessEnv): boolean => {
  const raw = env[CONFIRM_WRITES_VARIABLE]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return false;
  if ((ON as readonly string[]).includes(raw)) return true;
  if ((OFF as readonly string[]).includes(raw)) return false;
  throw new Error(`${CONFIRM_WRITES_VARIABLE} "${env[CONFIRM_WRITES_VARIABLE]?.trim()}" is not one of ${[...ON, ...OFF].join(", ")} (or empty, which is off)`);
};

/**
 * The full policy of the vendor's catalog under this environment, and whether
 * writes are confirmed in it: the one place the setting reaches the policy, so
 * the server (src/index.ts) and the tests (test/harness.ts) cannot differ.
 */
export const policyFromEnv = (catalog: readonly ToolSpec[], env: NodeJS.ProcessEnv): { readonly policy: ToolPolicy; readonly confirmWrites: boolean } => {
  const confirmWrites = confirmWritesFrom(env);
  return { policy: policyFor(catalog, { confirmWrites }), confirmWrites };
};
