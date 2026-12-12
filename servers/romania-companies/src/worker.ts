/**
 * romania-companies as a Cloudflare Worker: the public server (no sign-in,
 * read tools only) that index.ts serves on Node, with the same name,
 * instructions, policy and tools. scripts/workers.ts bundles it into one ES
 * module; docs/configuration.md says how to deploy and configure it.
 *
 * The open data is not downloaded or built here: a scheduled job builds it
 * with scripts/build-data.ts. The first load imports every row into one of two
 * D1 databases, bound as MCP_DB_BLUE and MCP_DB_GREEN, the one not in use;
 * once it has checked that database, the job moves the pointer
 * `romania-companies/current.json` in the R2 bucket bound as MCP_DATA to name
 * its binding, and this Worker follows the pointer (docs/configuration.md, A
 * public server on Cloudflare Workers). A database that does not answer when
 * the pointer moves to it is not used: the Worker keeps answering from the one
 * it had. Every later build is a diff (infra/export/diff.ts) that the job
 * writes into the database in use, only the rows that changed: a query made
 * while it runs may see a company before its people are updated.
 *
 * ANAF's VAT registry and balance sheets are asked live, as on Node, through
 * the kit's pacer: with the MCP_PACER binding every isolate takes its turns
 * from one place. A deployment that sets MCP_EGRESS_ALLOW lists their host,
 * webservicesp.anaf.ro.
 *
 * A Worker has no files to read, so the version, title, home page and icon
 * come into the bundle when it is built: the package.json as JSON, the icon
 * as bytes (a Data rule).
 */
import { bucketOf, d1Of, followPointer, identityOf, serveWorker, versionOf, type WorkerEnv } from "@foreverworks/mcp-kit/worker";

import icon from "../icons/icon-48.png";
import pkg from "../package.json" with { type: "json" };
import type { DataPort, Deps } from "./app/ports.js";
import { TIME_ZONE } from "./domain/calendar.js";
import { fail } from "./domain/errors.js";
import { makeAnaf } from "./infra/anaf.js";
import { makeD1Data } from "./infra/d1data.js";
import { makeRegistry } from "./infra/registry.js";
import { d1Sql } from "./infra/sql/d1.js";
import { d1TableName, type SqlValue } from "./infra/sql/port.js";
import { INSTRUCTIONS } from "./mcp/instructions.js";
import { POLICY } from "./mcp/policy.js";
import { registerAll } from "./mcp/register.js";

export { UpstreamPacer } from "@foreverworks/mcp-kit/worker";

/** The pointer's format: the one scripts/build-data.ts writes (infra/export/d1.ts). */
const FORMAT = "romania-companies/1";

/** The two databases the job alternates between; a pointer naming any other binding is refused. */
const DATABASES: readonly string[] = ["MCP_DB_BLUE", "MCP_DB_GREEN"];

/** The Worker's bindings as the latest request handed them over: a database binding reaches code only with a request. */
const bound: { env: WorkerEnv } = { env: {} };

const follower = followPointer({
  server: "romania-companies",
  formats: [FORMAT],
  load: async (_bucket, pointer) => {
    const binding = pointer.binding;
    if (binding === undefined || !DATABASES.includes(binding)) throw new Error(`the data pointer names ${binding === undefined ? "no database" : `the database ${binding}`}, and this server reads ${DATABASES.join(" or ")}`);
    const data = makeD1Data(d1Sql({ prepare: (sql) => d1Of(bound.env, binding).prepare(sql) }));
    // Both sources' meta tables answer, or the database is not ready and the one held stays.
    await data.status();
    return data;
  },
});

/** The database to answer from; with none loaded yet (nothing published, or it does not answer), the tool says the data is not ready. */
const live = async (): Promise<DataPort> => {
  try {
    return (await follower.current()).value;
  } catch (thrown: unknown) {
    return fail({ kind: "not_ready", message: `the company data is not available yet: ${thrown instanceof Error ? thrown.message : String(thrown)}` });
  }
};

/**
 * The data port the tools see: each query asks for the database the pointer
 * named last. A refresh lands between queries, so one tool call made just as
 * the pointer moves may read some rows from each database; both hold the same
 * sources a rebuild apart, joined on the same keys.
 */
const data: DataPort = {
  start: () => undefined,
  refreshNow: async () => undefined,
  has: () => true,
  status: async () => (await live()).status(),
  stop: () => undefined,
  sql: {
    all: async <T>(sql: string, params?: readonly SqlValue[]) => (await live()).sql.all<T>(sql, params),
    get: async <T>(sql: string, params?: readonly SqlValue[]) => (await live()).sql.get<T>(sql, params),
    table: d1TableName,
  },
};

const deps: Deps = { data, anaf: makeAnaf(), now: Date.now, timeZone: TIME_ZONE };
const registry = makeRegistry(data);

export default serveWorker({
  name: "romania-companies",
  version: versionOf(pkg, "of romania-companies"),
  ...identityOf(pkg, icon, "of romania-companies"),
  instructions: INSTRUCTIONS,
  policy: POLICY,
  register: (server) => registerAll(server, deps, registry),
  bind: (env, ctx) => {
    bound.env = env;
    follower.bind(bucketOf(env), ctx);
  },
});
