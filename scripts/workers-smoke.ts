/**
 * Runs each built Worker bundle (scripts/workers.ts) in workerd, the runtime
 * Cloudflare runs Workers on, pinned in the root package.json, and drives it
 * over HTTP as a client on the internet would, through the public host
 * `mcp.example.com`:
 *
 * - initialize (protocol 2025-11-25), tools/list, and live calls of the
 *   server's own tools (LIVE_STEPS: bnr reads today's EUR rate from BNR, ecb
 *   today's USD rate from the ECB; anaf-efactura runs each of its seven tools
 *   against ANAF's public services; trademarks searches USPTO for a common
 *   word, through the shared pacer);
 * - the same through an SDK client of protocol 2026-07-28;
 * - a wrong host (421), a wrong path (404), a GET (405), an empty body (400),
 *   a body over the limit (413);
 * - a burst over the in-memory rate (429 with Retry-After), and the same
 *   burst with an unmetered token, which passes.
 *
 * It also times how long workerd takes to load the bundle and listen, against
 * an empty Worker, and how long the first initialize takes.
 *
 * A server whose worker.json binds Durable Objects runs with them (in memory),
 * and one that paces an upstream (PACED) also runs as two isolates against a
 * fake upstream on this machine, which notes when each request arrives: a
 * burst of calls split between the isolates must reach it at least the gap
 * apart with MCP_PACER bound, and does not without it (the check that the
 * measure can fail). The same run times a call with the binding and without,
 * whose difference is the pacer's round trip to its Durable Object.
 *
 * A server whose worker.json declares `r2_buckets` or `d1_databases` (public
 * data, mcp-kit's workerData.ts) runs under Miniflare instead, which provides
 * those bindings in memory, with the same checks and its LIVE_STEPS. Its
 * bindings are seeded first from the optional module
 * `servers/<server>/scripts/worker-seed.ts`, which exports
 * `seed(): Promise<WorkerSeed>`: `r2` maps object keys to bytes (put in the
 * bucket named MCP_DATA, else the first declared), `d1` maps a database
 * binding's name to SQL run in it, one statement per line (D1's `exec`). Miniflare
 * runs the workerd of its own release, which may be older than the pinned one:
 * the Worker then runs at the older of the two compatibility dates, and the
 * run says so. The servers without data keep the pinned workerd.
 *
 *   npx tsx scripts/workers-smoke.ts [--dir <dir>] [server ...]
 *
 * The live calls reach the server's upstream from this machine, each tried
 * three times with a pause between before it counts as failed, so a blip at
 * the upstream does not fail a build and an outage does. Exits 1 on any check
 * that fails.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { SMOKE_ENV as ANAF_EFACTURA_ENV, STEPS as ANAF_EFACTURA_STEPS } from "./workers-smoke-anaf-efactura.js";
import type { WorkerConfig } from "./workers.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKERD = join(ROOT, "node_modules", ".bin", "workerd");

const HOST = "mcp.example.com";
const UNMETERED_TOKEN = "workers-smoke-unmetered-token";

/** What a live call answered, as a step's check reads it. */
export type LiveResult = {
  /** The first text block parsed as JSON, else the structured content, else the text itself. */
  readonly data: unknown;
  /** The files attached to the answer. */
  readonly resources: readonly { readonly uri: string; readonly mimeType?: string; readonly text?: string; readonly blob?: string }[];
};

type Call = { readonly tool: string; readonly arguments: Readonly<Record<string, unknown>> };

/** US first: what trademarks' search answers for the office it searched. */
type OfficeSection = { readonly office?: string; readonly searched?: boolean; readonly found?: number };

/**
 * Servers that pace an upstream with a keyed pacer: the variable that points
 * the server at that upstream, a call that makes exactly one request to it,
 * and the pacer's gap.
 */
export const PACED: Readonly<Record<string, { readonly upstream: string; readonly call: Call; readonly gapMs: number }>> = {
  trademarks: { upstream: "TRADEMARKS_USPTO_URL", call: { tool: "search_marks", arguments: { name: "Harbor", offices: ["US"] } }, gapMs: 1000 },
};

/**
 * One live call of a server's tool. `arguments` may use what earlier steps put
 * in `state`; `check` says what is wrong with the answer, or nothing, and may
 * put things in `state` for the steps after it. `sdk` also runs the step
 * through the SDK client of protocol 2026-07-28, which only a step that needs
 * no state may do; `pauseMs` is the wait after it, for an upstream that allows
 * a request a second (default LIVE_PAUSE_MS).
 */
export type LiveStep = {
  readonly tool: string;
  readonly arguments: (state: Map<string, string>) => Record<string, unknown>;
  readonly check: (result: LiveResult, state: Map<string, string>) => string | undefined;
  readonly sdk?: boolean;
  readonly pauseMs?: number;
};

/** The wait after a live step, so a server whose upstream allows about a request a second is not hurried. */
export const LIVE_PAUSE_MS = 1_500;

/** Servers whose Worker serves a part of their toolsets (TRADEMARKS_TOOLSETS and the like): each tool it lists must still be Node's. */
const TOOLSET_WORKERS: ReadonlySet<string> = new Set(["trademarks"]);

/** The tool list of a Worker that is not the Node server's (legislatie: it holds a copy of some acts, and Node reads any). */
export const WORKER_SNAPSHOT = "tools.worker.snapshot.json";
/** The snapshot a server's Worker is held to: its own when it keeps one, else the Node server's. */
export const snapshotOf = (server: string, root: string = ROOT): string => (existsSync(join(root, "servers", server, "test", WORKER_SNAPSHOT)) ? WORKER_SNAPSHOT : "tools.snapshot.json");

/** The live calls of each server's own tools, in order. */
export const LIVE_STEPS: Readonly<Record<string, readonly LiveStep[]>> = {
  bnr: [{ tool: "rate", sdk: true, arguments: () => ({ currency: "EUR" }), check: () => undefined }],
  ecb: [{ tool: "rate", sdk: true, arguments: () => ({ currency: "USD" }), check: () => undefined }],
  "anaf-efactura": ANAF_EFACTURA_STEPS,
  "romania-trains": [
    // Answered from the seeded snapshot (servers/romania-trains/scripts/worker-seed.ts): invented stations and trains, one change at Ștefănești Vale.
    {
      tool: "find_station",
      sdk: true,
      arguments: () => ({ query: "stefanesti" }),
      check: (result) => {
        const stations = (result.data as { stations?: readonly { code?: string; name?: string }[] } | undefined)?.stations ?? [];
        return stations.some((s) => s.code === "300" && s.name === "Ștefănești Vale") ? undefined : `the seeded station was not found: ${JSON.stringify(result.data).slice(0, 300)}`;
      },
      pauseMs: 0,
    },
    {
      tool: "station_board",
      sdk: true,
      arguments: () => ({ station: "Bravo", date: "2026-12-14", from_time: "00:00" }),
      check: (result) => {
        const trains = (result.data as { trains?: readonly { number?: string }[] } | undefined)?.trains ?? [];
        return trains.some((t) => t.number === "200") ? undefined : `the board lacks train 200: ${JSON.stringify(result.data).slice(0, 300)}`;
      },
      pauseMs: 0,
    },
    {
      tool: "journeys",
      sdk: true,
      arguments: () => ({ from: "Alfa Nord", to: "Delta Est", date: "2026-12-14", after: "07:00" }),
      check: (result) => {
        const found = (result.data as { journeys?: readonly { changes?: number; departs?: string; arrives?: string }[] } | undefined)?.journeys ?? [];
        return found.length === 1 && found[0]?.changes === 1 && found[0].departs === "2026-12-14T08:00" && found[0].arrives === "2026-12-14T11:00" ? undefined : `unexpected journeys: ${JSON.stringify(result.data).slice(0, 300)}`;
      },
      pauseMs: 0,
      },
    ],
  legislatie: [
    // Answered from the seeded pack (servers/legislatie/scripts/worker-seed.ts): the test fixtures' acts, the Codul fiscal with three consolidations.
    {
      tool: "codes",
      sdk: true,
      arguments: () => ({}),
      check: (result) => {
        const { codes = [] } = result.data as { codes?: readonly { key?: string; consolidated_on?: string }[] };
        return codes.some((c) => c.key === "cod-fiscal" && c.consolidated_on === "2026-10-25") ? undefined : `the seeded Codul fiscal is not listed: ${JSON.stringify(result.data).slice(0, 300)}`;
      },
      pauseMs: 0,
    },
    {
      tool: "read_articles",
      sdk: true,
      arguments: () => ({ act: "Legea 227/2015", articles: "2" }),
      check: (result) => {
        const { articles = [], checked_at: checked } = result.data as { articles?: readonly { number?: string; text?: string }[]; checked_at?: string };
        return articles[0]?.number === "2" && (articles[0].text ?? "").length > 100 && checked !== undefined ? undefined : `article 2 was not read: ${JSON.stringify(result.data).slice(0, 300)}`;
      },
      pauseMs: 0,
    },
    {
      // The consolidation in force that day is one the portal lists and the seed lacks: the held one before it answers, and the note names what is missing.
      tool: "read_articles",
      sdk: true,
      arguments: () => ({ act: "cod-fiscal", articles: "2", as_of: "2026-08-10" }),
      check: (result) => {
        const { articles = [], note = "", consolidated_on: on } = result.data as { articles?: readonly { text?: string }[]; note?: string; consolidated_on?: string };
        return on === "2026-01-01" && articles[0]?.text === "(1) Textul articolului 2 de la 1 ianuarie 2026." && note.includes("Text missing") && note.includes("2026-08-08") ? undefined : `the earlier text, or what it lacks, is not said: ${JSON.stringify(result.data).slice(0, 500)}`;
      },
      pauseMs: 0,
    },
    {
      tool: "search_in_act",
      sdk: true,
      arguments: () => ({ act: "cod-fiscal", query: "principiile fiscalitatii" }),
      check: (result) => (((result.data as { hits?: readonly { number?: string }[] }).hits ?? [])[0]?.number === "3" ? undefined : `article 3 is not the first hit: ${JSON.stringify(result.data).slice(0, 300)}`),
      pauseMs: 0,
    },
    {
      tool: "export_act",
      sdk: true,
      arguments: () => ({ act: "norme-cod-fiscal" }),
      check: (result) => {
        const { items = [], totals } = result.data as { items?: readonly unknown[]; totals?: { points?: number; annexes?: number } };
        return items.length > 10 && totals?.points === 13 && totals.annexes === 1 ? undefined : `the norms were not exported: ${JSON.stringify(result.data).slice(0, 300)}`;
      },
      pauseMs: 0,
    },
  ],
  "bucharest-transit": [
    // Answered from the seeded index (the invented city of the server's test fixture, calendar 2026-11-01 to 2027-01-31); Monday 2026-12-07 is inside it, whatever day it is now.
    {
      tool: "find_station",
      sdk: true,
      arguments: () => ({ query: "centru" }),
      check: (result) => {
        const ids = ((result.data as { places?: readonly { id?: string }[] } | undefined)?.places ?? []).map((p) => p.id);
        return ids.includes("metro:ST_C") ? undefined : `no metro:ST_C among ${JSON.stringify(ids)}`;
      },
    },
    {
      tool: "station",
      arguments: () => ({ station: "Centru", date: "2026-12-07" }),
      check: (result) => (JSON.stringify(result.data).includes("M9") && JSON.stringify(result.data).includes("M8") ? undefined : `the lines at Centru are missing: ${JSON.stringify(result.data).slice(0, 300)}`),
    },
    {
      tool: "route",
      arguments: () => ({ from: "Alfa", to: "Est", date: "2026-12-07", depart_at: "08:00", limit: 1 }),
      check: (result) => {
        const first = (result.data as { journeys?: readonly { departs?: string; arrives?: string; minutes?: number }[] } | undefined)?.journeys?.[0];
        return first?.departs === "2026-12-07T08:00" && first.arrives === "2026-12-07T08:08" && first.minutes === 8 ? undefined : `Alfa to Est: ${JSON.stringify(first)}`;
      },
    },
    {
      tool: "departures",
      arguments: () => ({ station: "Centru 1", line: "M9", date: "2026-12-07", time: "08:00", window_minutes: 10 }),
      check: (result) => (JSON.stringify(result.data).includes("2026-12-07T08:04") ? undefined : `no 08:04 departure: ${JSON.stringify(result.data).slice(0, 300)}`),
    },
  ],
  trademarks: [
    {
      tool: "search_marks",
      sdk: true,
      arguments: () => ({ name: "Harbor", offices: ["US"] }),
      // An office that could not be searched is an answer too, so the US must have been searched, and have found marks.
      check: (result) => {
        const offices = (result.data as { offices?: readonly OfficeSection[] } | undefined)?.offices ?? [];
        return offices.some((o) => o.office === "US" && o.searched === true && (o.found ?? 0) > 0) ? undefined : `the US office was not searched, or found nothing: ${JSON.stringify(result.data).slice(0, 300)}`;
      },
    },
  ],
  "romania-companies": [
    // Answered from the seeded D1 database (servers/romania-companies/scripts/worker-seed.ts): the test fixtures' invented companies.
    {
      tool: "search_companies",
      sdk: true,
      arguments: () => ({ name: "brutaria" }),
      check: (result) => (JSON.stringify(result.data).toUpperCase().includes("BRUT") ? undefined : `no seeded bakery found: ${JSON.stringify(result.data).slice(0, 300)}`),
      pauseMs: 0,
    },
    {
      tool: "company",
      sdk: true,
      arguments: () => ({ company: "32601971", live: false }),
      check: (result) => (JSON.stringify(result.data).includes("32601971") ? undefined : `the seeded company was not found: ${JSON.stringify(result.data).slice(0, 300)}`),
      pauseMs: 0,
    },
    {
      tool: "find_caen",
      sdk: true,
      arguments: () => ({ query: "6210" }),
      check: (result) => (JSON.stringify(result.data).includes("6210") ? undefined : `CAEN 6210 was not found: ${JSON.stringify(result.data).slice(0, 300)}`),
      pauseMs: 0,
    },
    // ANAF's live VAT registry, through the pacer, for a large public company.
    {
      tool: "vat_status",
      sdk: true,
      arguments: () => ({ cuis: ["14399840"] }),
      check: (result) => (JSON.stringify(result.data).includes("14399840") ? undefined : `ANAF did not answer for 14399840: ${JSON.stringify(result.data).slice(0, 300)}`),
    },
  ],
};

/** Variables a server's Worker needs beyond the shared ones. */
const SERVER_ENV: Readonly<Record<string, Readonly<Record<string, string>>>> = { "anaf-efactura": ANAF_EFACTURA_ENV };

/** The variables the smoke gives every Worker: a small rate and body limit, so the 429 and 413 are cheap to reach. */
export const smokeEnv = (server: string): Readonly<Record<string, string>> => ({
  MCP_HTTP_PUBLIC_HOSTS: HOST,
  MCP_HTTP_PATH: `/${server}`,
  MCP_MAX_ACCESS: "read",
  MCP_HTTP_RATE: "0.5/12",
  MCP_HTTP_MAX_BODY: "16384",
  MCP_HTTP_UNMETERED_TOKEN_SHA256: createHash("sha256").update(UNMETERED_TOKEN).digest("hex"),
  ...SERVER_ENV[server],
});

type ToolResult = { readonly isError?: boolean; readonly structuredContent?: unknown; readonly content?: readonly { readonly type: string; readonly text?: string; readonly resource?: LiveResult["resources"][number] }[] };

/** A tool's result as a step's check reads it. */
export const liveResultOf = (result: ToolResult | undefined): LiveResult => {
  const text = result?.content?.find((c) => c.type === "text")?.text;
  const data = ((): unknown => {
    if (text === undefined) return result?.structuredContent;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return result?.structuredContent ?? text;
    }
  })();
  return { data, resources: (result?.content ?? []).flatMap((c) => (c.type === "resource" && c.resource !== undefined ? [c.resource] : [])) };
};

/** What a server's `scripts/worker-seed.ts` puts in the bindings before the smoke runs. */
export type WorkerSeed = {
  /** Object key to bytes, for the R2 bucket (the one named MCP_DATA, else the first declared). */
  readonly r2?: Readonly<Record<string, Uint8Array>>;
  /** D1 binding name to SQL, one statement per line, run in that database. */
  readonly d1?: Readonly<Record<string, string>>;
};

/** Whether a server's Worker needs bindings only Miniflare provides: it declares R2 buckets or D1 databases. */
export const needsMiniflare = (config: Pick<WorkerConfig, "r2_buckets" | "d1_databases"> & Readonly<Record<string, unknown>>): boolean => (config.r2_buckets ?? []).length > 0 || (config.d1_databases ?? []).length > 0;

/** The bucket a seed's `r2` goes into: MCP_DATA when declared, else the first. */
export const seedBucketOf = (config: Pick<WorkerConfig, "r2_buckets">): string | undefined => {
  const names = (config.r2_buckets ?? []).map((binding) => binding.name);
  return names.includes("MCP_DATA") ? "MCP_DATA" : names[0];
};

/** The older of two `YYYY-MM-DD` dates. */
export const olderDate = (a: string, b: string): string => (a < b ? a : b);

/** workerd's date as a package version names it (`1.<YYYYMMDD>.<n>`), as a compatibility date. */
const dateOfWorkerd = (version: string): string => {
  const match = /^1\.(\d{4})(\d{2})(\d{2})\.\d+$/.exec(version);
  if (match === null) throw new Error(`workerd ${version} is not a version that names its date`);
  return `${match[1]}-${match[2]}-${match[3]}`;
};

/** The compatibility date of the workerd that Miniflare runs (its own release's, not the pinned one). */
const miniflareWorkerdDate = (): string => {
  const requireFromMiniflare = createRequire(createRequire(import.meta.url).resolve("miniflare"));
  const { version } = JSON.parse(readFileSync(requireFromMiniflare.resolve("workerd/package.json"), "utf8")) as { readonly version: string };
  return dateOfWorkerd(version);
};

/** The options Miniflare runs one bundle with: its variables as plain bindings, and the storage and Durable Object bindings worker.json declares. */
export const miniflareOptions = (
  bundle: string,
  config: Pick<WorkerConfig, "compatibility_date" | "compatibility_flags" | "durable_objects" | "r2_buckets" | "d1_databases">,
  port: number,
  env: Readonly<Record<string, string>>,
  date: string,
) => ({
  modules: [{ type: "ESModule" as const, path: bundle }],
  modulesRoot: dirname(bundle),
  compatibilityDate: date,
  compatibilityFlags: [...config.compatibility_flags],
  bindings: { ...env },
  r2Buckets: (config.r2_buckets ?? []).map((binding) => binding.name),
  d1Databases: (config.d1_databases ?? []).map((binding) => binding.name),
  durableObjects: Object.fromEntries((config.durable_objects ?? []).map((binding) => [binding.name, binding.class_name])),
  unsafeEphemeralDurableObjects: true,
  // Miniflare drops cf-connecting-ip by default, the header a Worker's caller is read from: the smoke sets it.
  stripCfConnectingIp: false,
  // Miniflare 5 takes a configuration shape of its own; convertV4MiniflareOptions maps the flat options of the releases before it, which these are.
  host: "127.0.0.1",
  port,
});

/** The module that seeds a server's bindings, if it has one. */
const seedOf = async (server: string): Promise<WorkerSeed> => {
  const path = join(ROOT, "servers", server, "scripts", "worker-seed.ts");
  if (!existsSync(path)) return {};
  const module = (await import(pathToFileURL(path).href)) as { readonly seed?: () => Promise<WorkerSeed> };
  if (typeof module.seed !== "function") throw new Error(`servers/${server}/scripts/worker-seed.ts does not export seed()`);
  return module.seed();
};

/** A bundle under Miniflare, its bindings seeded; how long it took to listen; and how to stop it. */
const startMiniflare = async (server: string, bundle: string, config: WorkerConfig): Promise<{ readonly port: number; readonly startupMs: number; readonly log: string[]; readonly date: string; readonly stop: () => Promise<void> }> => {
  const { Miniflare, Log, LogLevel, convertV4MiniflareOptions } = await import("miniflare");
  const log: string[] = [];
  class Collected extends Log {
    protected override log(message: string): void {
      log.push(message);
    }
  }
  const date = olderDate(config.compatibility_date, miniflareWorkerdDate());
  const port = await freePort();
  const started = performance.now();
  const mf = new Miniflare(convertV4MiniflareOptions({ ...miniflareOptions(resolve(bundle), config, port, smokeEnv(server), date), log: new Collected(LogLevel.INFO) }));
  try {
    await mf.ready;
    const seed = await seedOf(server);
    const bucket = seedBucketOf(config);
    if (seed.r2 !== undefined) {
      if (bucket === undefined) throw new Error(`servers/${server}/scripts/worker-seed.ts seeds r2, and worker.json declares no r2_buckets`);
      const r2 = await mf.getR2Bucket(bucket);
      for (const [key, bytes] of Object.entries(seed.r2)) await r2.put(key, bytes);
    }
    for (const [name, sql] of Object.entries(seed.d1 ?? {})) {
      if (!(config.d1_databases ?? []).some((binding) => binding.name === name)) throw new Error(`servers/${server}/scripts/worker-seed.ts seeds ${name}, which worker.json does not declare in d1_databases`);
      await (await mf.getD1Database(name)).exec(sql);
    }
  } catch (error: unknown) {
    await mf.dispose().catch(() => undefined);
    throw error;
  }
  return { port, startupMs: performance.now() - started, log, date, stop: () => mf.dispose() };
};

/** A Cap'n Proto string literal. */
const capnpText = (value: string): string => JSON.stringify(value);

/** How workerd runs a bundle: the isolates, the Durable Objects, and what the Worker's fetch may reach. */
export type WorkerdOptions = {
  /** Bind the Durable Object namespaces worker.json declares (true), or none, to see the Worker without them. */
  readonly durableObjects?: boolean;
  /** workerd's network allow list for the Worker's fetch: the internet, and `local` for a fake upstream on this machine. */
  readonly allow?: readonly string[];
};

/**
 * workerd's configuration for one bundle, served on each of `ports` by an
 * isolate of its own (a service each), with its variables as text bindings.
 * The first isolate holds the Durable Objects worker.json declares, in
 * memory, and the others bind to that same namespace, as every isolate of a
 * deployed Worker does.
 */
export const workerdConfig = (
  module: string,
  config: Pick<WorkerConfig, "compatibility_date" | "compatibility_flags" | "durable_objects">,
  ports: number | readonly number[],
  env: Readonly<Record<string, string>>,
  { durableObjects = true, allow = ["public"] }: WorkerdOptions = {},
): string => {
  const listening = typeof ports === "number" ? [ports] : ports;
  const objects = durableObjects ? (config.durable_objects ?? []) : [];
  const classes = [...new Set(objects.map((binding) => binding.class_name))];
  const texts = Object.entries(env).map(([name, text]) => `(name = ${capnpText(name)}, text = ${capnpText(text)})`);
  const worker = (i: number): string[] => {
    const namespaces = objects.map(
      (binding) => `(name = ${capnpText(binding.name)}, durableObjectNamespace = ${i === 0 ? capnpText(binding.class_name) : `(className = ${capnpText(binding.class_name)}, serviceName = "main")`})`,
    );
    return [
      `const ${i === 0 ? "worker" : `worker${i}`} :Workerd.Worker = (`,
      `  modules = [ (name = ${capnpText(module)}, esModule = embed ${capnpText(module)}) ],`,
      `  compatibilityDate = ${capnpText(config.compatibility_date)},`,
      `  compatibilityFlags = [${config.compatibility_flags.map(capnpText).join(", ")}],`,
      ...(i === 0 && classes.length > 0
        ? [`  durableObjectNamespaces = [${classes.map((name) => `(className = ${capnpText(name)}, uniqueKey = ${capnpText(`smoke-${name}`)})`).join(", ")}],`, "  durableObjectStorage = (inMemory = void),"]
        : []),
      `  bindings = [${[...texts, ...namespaces].join(", ")}],`,
      ");",
    ];
  };
  const serviceOf = (i: number): string => (i === 0 ? "main" : `main${i}`);
  return [
    'using Workerd = import "/workerd/workerd.capnp";',
    "const config :Workerd.Config = (",
    "  services = [",
    ...listening.map((_, i) => `    (name = ${capnpText(serviceOf(i))}, worker = .${i === 0 ? "worker" : `worker${i}`}),`),
    `    (name = "internet", network = (allow = [${allow.map(capnpText).join(", ")}], tlsOptions = (trustBrowserCas = true))),`,
    "  ],",
    `  sockets = [ ${listening.map((port, i) => `(name = ${capnpText(`http${i === 0 ? "" : i}`)}, address = ${capnpText(`127.0.0.1:${port}`)}, http = (), service = ${capnpText(serviceOf(i))})`).join(", ")} ],`,
    ");",
    ...listening.flatMap((_, i) => worker(i)),
    "",
  ].join("\n");
};

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => (typeof address === "object" && address !== null ? resolve(address.port) : reject(new Error("no port"))));
    });
  });

const listening = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

/** workerd serving one bundle; how long it took to listen; and how to stop it (by its own PID). */
const startWorkerd = async (dir: string, port: number): Promise<{ readonly child: ChildProcess; readonly startupMs: number; readonly log: string[] }> => {
  const log: string[] = [];
  const started = performance.now();
  const child = spawn(WORKERD, ["serve", join(dir, "config.capnp")], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (chunk: Buffer) => log.push(chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => log.push(chunk.toString("utf8")));
  const exited = { code: null as number | null };
  child.once("exit", (code) => (exited.code = code ?? -1));
  for (;;) {
    if (exited.code !== null) throw new Error(`workerd exited with ${exited.code} before it listened:\n${log.join("")}`);
    if (await listening(port)) return { child, startupMs: performance.now() - started, log };
    if (performance.now() - started > 30_000) {
      child.kill();
      throw new Error(`workerd did not listen within 30 s:\n${log.join("")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

type Answer = { readonly status: number; readonly headers: Readonly<Record<string, string | string[] | undefined>>; readonly body: string };

/** One request to workerd with the Host header a client on the internet sends, which fetch does not let a caller set. */
const send = (port: number, options: { readonly path: string; readonly method?: string; readonly host?: string; readonly from?: string; readonly body?: string; readonly headers?: Readonly<Record<string, string>> }): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: options.path,
        method: options.method ?? "POST",
        headers: {
          host: options.host ?? HOST,
          "cf-connecting-ip": options.from ?? "192.0.2.10",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end(options.body ?? "");
  });

/** fetch for the SDK's client, sent with the public Host header; the answer streams, so an SSE answer reads as one. */
const fetchVia =
  (port: number, from: string) =>
  async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = request.body === null ? undefined : Buffer.from(await request.arrayBuffer());
    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = { host: HOST, "cf-connecting-ip": from };
      request.headers.forEach((value, key) => (headers[key] = value));
      const req = httpRequest({ host: "127.0.0.1", port, path: `${url.pathname}${url.search}`, method: request.method, headers }, (res) => {
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) if (typeof value === "string") responseHeaders.set(key, value);
        const status = res.statusCode ?? 0;
        resolve(new Response(status === 202 || status === 204 ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), { status, headers: responseHeaders }));
      });
      req.on("error", reject);
      req.end(body);
    });
  };

/** How often, and after how long, a live call is tried again: a blip at the upstream should not fail a build, an outage still does. */
export const LIVE_ATTEMPTS = 3;
const LIVE_BACKOFF_MS = [2_000, 6_000];

/**
 * A live call, tried up to LIVE_ATTEMPTS times with a growing pause between.
 * The answer of the last attempt, saying how many were made when none passed,
 * so a failure reads as the upstream being down rather than the Worker broken.
 */
const withRetries = async (attempt: () => Promise<{ readonly ok: boolean; readonly text: string }>): Promise<{ readonly ok: boolean; readonly text: string }> => {
  const tries: string[] = [];
  for (let n = 0; n < LIVE_ATTEMPTS; n++) {
    const outcome = await attempt().catch((error: unknown) => ({ ok: false, text: error instanceof Error ? error.message : String(error) }));
    if (outcome.ok) return n === 0 ? outcome : { ok: true, text: `${outcome.text} (attempt ${n + 1})` };
    tries.push(outcome.text);
    if (n < LIVE_ATTEMPTS - 1) await new Promise((resolve) => setTimeout(resolve, LIVE_BACKOFF_MS[n] ?? 6_000));
  }
  return { ok: false, text: `failed ${LIVE_ATTEMPTS} times, so the server's upstream is likely down (the checks that need no upstream say whether the Worker is): ${tries.at(-1)}` };
};

const rpc = (id: number, method: string, params: unknown): string => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const INITIALIZE = rpc(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "workers-smoke", version: "1.0.0" } });

/** One server's checks against its running Worker; each line a check, and whether every one passed. */
const smoke = async (server: string, port: number): Promise<{ readonly lines: readonly string[]; readonly ok: boolean; readonly initializeMs: number }> => {
  const lines: string[] = [];
  const state = { ok: true };
  const check = (passed: boolean, line: string): void => {
    lines.push(`${passed ? "ok  " : "FAIL"} ${line}`);
    if (!passed) state.ok = false;
  };
  const path = `/${server}`;

  const before = performance.now();
  const init = await send(port, { path, body: INITIALIZE });
  const initializeMs = performance.now() - before;
  const info = (JSON.parse(init.body || "{}") as { result?: { protocolVersion?: string; serverInfo?: { name?: string; version?: string; icons?: unknown[] } } }).result;
  check(init.status === 200 && info?.serverInfo?.name === server && info.protocolVersion === "2025-11-25" && (info.serverInfo.icons?.length ?? 0) > 0,
    `initialize: ${init.status}, ${info?.serverInfo?.name} ${info?.serverInfo?.version}, protocol ${info?.protocolVersion}, ${info?.serverInfo?.icons?.length ?? 0} icon (${initializeMs.toFixed(0)} ms)`);
  const initialized = await send(port, { path, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  check(initialized.status === 202, `notifications/initialized: ${initialized.status}`);

  const list = await send(port, { path, body: rpc(2, "tools/list", {}) });
  const listed = (JSON.parse(list.body || "{}") as { result?: { tools?: { name: string }[] } }).result?.tools ?? [];
  const tools = listed.map((t) => t.name);
  check(list.status === 200 && tools.length > 0, `tools/list: ${list.status}, ${tools.join(", ")}`);
  // A server that keeps a snapshot of its tool list (test/tools.snapshot.json) must list on Workers each tool as Node
  // lists it, in any order, without the schemas' `$schema` (the wire has it, the SDK's parse of the Node snapshot drops
  // it); and all of them, unless its Worker serves a part of its toolsets (TOOLSET_WORKERS). A server whose Worker
  // answers from other data than Node, and says so in its tools, keeps a second snapshot, of the Worker's list.
  const snapshotFile = snapshotOf(server);
  const snapshotPath = join(ROOT, "servers", server, "test", snapshotFile);
  if (existsSync(snapshotPath)) {
    const canonical = (value: unknown): unknown =>
      Array.isArray(value) ? value.map(canonical) : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([k]) => k !== "$schema").sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)])) : value;
    const byName = (tools: readonly { name: string }[]): string => JSON.stringify(canonical([...tools].sort((a, b) => a.name.localeCompare(b.name))));
    const node = JSON.parse(readFileSync(snapshotPath, "utf8")) as { name: string }[];
    const differing = listed.filter((t) => byName([t]) !== byName(node.filter((n) => n.name === t.name)));
    const missing = TOOLSET_WORKERS.has(server) ? [] : node.filter((n) => !listed.some((t) => t.name === n.name)).map((n) => n.name);
    const same = differing.length === 0 && missing.length === 0;
    const what = TOOLSET_WORKERS.has(server) ? `each of its ${listed.length} tools is the Node server's` : snapshotFile === WORKER_SNAPSHOT ? "tools/list is the Worker's own" : "tools/list is the Node server's";
    check(same, `${what} (test/${snapshotFile})${same ? "" : `: ${differing.length > 0 ? `differs in ${differing.map((t) => t.name).join(", ")}; worker: ${byName(differing.slice(0, 1)).slice(0, 900)}` : ""}${missing.length > 0 ? ` missing ${missing.join(", ")}` : ""}`}`);
  }

  const steps = LIVE_STEPS[server] ?? [];
  const memory = new Map<string, string>();
  for (const [index, step] of steps.entries()) {
    const args = step.arguments(memory);
    const outcome = await withRetries(async () => {
      const call = await send(port, { path, from: `192.0.2.${20 + index}`, body: rpc(3, "tools/call", { name: step.tool, arguments: args }) });
      const result = (JSON.parse(call.body || "{}") as { result?: ToolResult }).result;
      const problem = call.status !== 200 || result === undefined || result.isError === true ? `${call.status}, ${call.body.slice(0, 300)}` : step.check(liveResultOf(result), memory);
      return problem === undefined ? { ok: true, text: `${call.status}, ${call.body.length} bytes` } : { ok: false, text: problem };
    });
    check(outcome.ok, `tools/call ${step.tool}: ${outcome.text}`);
    await new Promise((resolve) => setTimeout(resolve, step.pauseMs ?? LIVE_PAUSE_MS));
  }

  const client = new Client({ name: "workers-smoke", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`https://${HOST}${path}`), { fetch: fetchVia(port, "192.0.2.11") }));
    const modernTools = (await client.listTools()).tools.map((t) => t.name);
    check(client.getNegotiatedProtocolVersion() === "2026-07-28" && modernTools.join() === tools.join(), `protocol ${client.getNegotiatedProtocolVersion()} through the SDK client: tools/list, ${modernTools.length} tools`);
    for (const step of steps.filter((candidate) => candidate.sdk === true)) {
      const outcome = await withRetries(async () => {
        const result = await client.callTool({ name: step.tool, arguments: step.arguments(new Map()) });
        return result.isError === true ? { ok: false, text: JSON.stringify(result.content) } : { ok: true, text: "ok" };
      });
      check(outcome.ok, `protocol 2026-07-28 tools/call ${step.tool}: ${outcome.text}`);
      await new Promise((resolve) => setTimeout(resolve, step.pauseMs ?? LIVE_PAUSE_MS));
    }
  } catch (error: unknown) {
    check(false, `protocol 2026-07-28 through the SDK client: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await client.close().catch(() => undefined);
  }

  const refusal = async (what: string, options: Parameters<typeof send>[1], status: number, body: string): Promise<void> => {
    const answer = await send(port, options);
    check(answer.status === status && answer.body === body && answer.headers["content-type"] === "text/plain; charset=utf-8", `${what}: ${answer.status} ${JSON.stringify(answer.body)}`);
  };
  await refusal("a wrong host", { path, host: "evil.example", body: INITIALIZE }, 421, "wrong host\n");
  await refusal("a wrong path", { path: "/elsewhere", body: INITIALIZE }, 404, "not found\n");
  await refusal("a GET", { path, method: "GET" }, 405, "stateless server: POST only\n");
  await refusal("an empty body", { path, from: "192.0.2.12", body: "" }, 400, "not JSON\n");
  await refusal("a body over MCP_HTTP_MAX_BODY", { path, from: "192.0.2.13", body: JSON.stringify({ pad: "x".repeat(20_000) }) }, 413, "body larger than 16384 bytes\n");

  const burst = await Promise.all(Array.from({ length: 16 }, () => send(port, { path, from: "198.51.100.77", body: INITIALIZE })));
  const refused = burst.filter((a) => a.status === 429);
  check(refused.length > 0 && refused.every((a) => a.body === "too many requests\n" && Number(a.headers["retry-after"]) >= 1),
    `a burst of 16 over a rate of 12: ${burst.length - refused.length} x 200, ${refused.length} x 429 (Retry-After ${refused[0]?.headers["retry-after"]})`);
  const unmetered = await Promise.all(Array.from({ length: 16 }, () => send(port, { path, from: "198.51.100.78", body: INITIALIZE, headers: { authorization: `Bearer ${UNMETERED_TOKEN}` } })));
  check(unmetered.every((a) => a.status === 200), `the same burst with an unmetered token: ${unmetered.filter((a) => a.status === 200).length} x 200`);
  return { lines, ok: state.ok, initializeMs };
};

/** A fake upstream on this machine: when each request reached it, and an empty JSON object for an answer. */
const fakeUpstream = async (): Promise<{ readonly url: string; readonly arrivals: number[]; readonly close: () => Promise<void> }> => {
  const arrivals: number[] = [];
  const server = createHttpServer((req, res) => {
    arrivals.push(performance.now());
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("the fake upstream has no port");
  return { url: `http://127.0.0.1:${address.port}/`, arrivals, close: () => new Promise((resolve) => server.close(() => resolve())) };
};

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};

/** How many calls the burst makes, split between the two isolates, and how many are timed one by one. */
export const BURST_CALLS = 6;
const TIMED_CALLS = 5;

/**
 * One paced server as two isolates against a fake upstream: a burst of
 * BURST_CALLS calls, half on each isolate, all at once, and the gaps between
 * their arrivals at the upstream; then TIMED_CALLS calls one by one, each
 * well after the slot before it, so none waits, and how long each took.
 */
const pacedRun = async (server: string, source: string, config: WorkerConfig, bound: boolean) => {
  const spec = PACED[server];
  if (spec === undefined) throw new Error(`${server} paces no upstream`);
  const upstream = await fakeUpstream();
  const dir = mkdtempSync(join(tmpdir(), "workers-paced-"));
  copyFileSync(source, join(dir, config.main_module));
  const ports = [await freePort(), await freePort()] as const;
  const env = { ...smokeEnv(server), MCP_HTTP_RATE: "100/100", [spec.upstream]: upstream.url };
  writeFileSync(join(dir, "config.capnp"), workerdConfig(config.main_module, config, ports, env, { durableObjects: bound, allow: ["public", "local"] }));
  const run = await startWorkerd(dir, ports[0]);
  try {
    const call = (port: number, from: string, id: number): Promise<Answer> =>
      send(port, { path: `/${server}`, from, body: rpc(id, "tools/call", { name: spec.call.tool, arguments: spec.call.arguments }) });
    await Promise.all(Array.from({ length: BURST_CALLS }, (_, i) => call(ports[i % 2] ?? ports[0], `192.0.2.${30 + i}`, 10 + i)));
    const arrived = [...upstream.arrivals].sort((a, b) => a - b);
    const spacings = arrived.slice(1).map((at, i) => at - (arrived[i] ?? at));
    const latencies: number[] = [];
    for (let i = 0; i < TIMED_CALLS; i++) {
      await new Promise((resolve) => setTimeout(resolve, spec.gapMs + 150));
      const started = performance.now();
      await call(ports[1], "192.0.2.40", 20 + i);
      latencies.push(performance.now() - started);
    }
    return { arrivals: arrived.length, spacings, latencyMs: median(latencies), log: run.log.join("") };
  } finally {
    run.child.kill();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
};

/** The shared pacer's checks for one paced server: lines, and whether every one passed. */
const pacedChecks = async (server: string, source: string, config: WorkerConfig): Promise<{ readonly lines: readonly string[]; readonly ok: boolean }> => {
  const spec = PACED[server];
  if (spec === undefined) return { lines: [], ok: true };
  const lines: string[] = [];
  const state = { ok: true };
  const check = (passed: boolean, line: string): void => {
    lines.push(`${passed ? "ok  " : "FAIL"} ${line}`);
    if (!passed) state.ok = false;
  };
  const ms = (values: readonly number[]): string => values.map((v) => v.toFixed(0)).join(", ");
  const shared = await pacedRun(server, source, config, true);
  // Timers fire to the millisecond, and the upstream notes arrival a little after the call leaves: a few ms short of the gap is the clocks, not the pacer.
  check(
    shared.arrivals === BURST_CALLS && Math.min(...shared.spacings) >= spec.gapMs - 15 && shared.log.includes("paced across every isolate through MCP_PACER"),
    `with MCP_PACER, ${BURST_CALLS} calls at once from 2 isolates reached the upstream ${ms(shared.spacings)} ms apart (gap ${spec.gapMs} ms)`,
  );
  const alone = await pacedRun(server, source, { ...config, durable_objects: [] }, false);
  check(
    alone.arrivals === BURST_CALLS && Math.min(...alone.spacings) < spec.gapMs / 2 && alone.log.includes("MCP_PACER is not bound"),
    `without it, each isolate paced alone: ${ms(alone.spacings)} ms apart`,
  );
  lines.push(`     a call with a free slot: ${shared.latencyMs.toFixed(1)} ms through MCP_PACER, ${alone.latencyMs.toFixed(1)} ms without (median of ${TIMED_CALLS}; the Durable Object's round trip in workerd is the difference)`);
  return { lines, ok: state.ok };
};

/** How long workerd takes to listen with this module, in a fresh folder. */
const timed = async (module: string, source: string, config: Pick<WorkerConfig, "compatibility_date" | "compatibility_flags" | "durable_objects">, env: Readonly<Record<string, string>>) => {
  const dir = mkdtempSync(join(tmpdir(), "workers-smoke-"));
  copyFileSync(source, join(dir, module));
  const port = await freePort();
  writeFileSync(join(dir, "config.capnp"), workerdConfig(module, config, port, env));
  const run = await startWorkerd(dir, port);
  return { ...run, port, dir };
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const dirAt = args.indexOf("--dir");
  const dir = dirAt >= 0 ? (args[dirAt + 1] ?? "workers") : "workers";
  const named = args.filter((arg, i) => arg !== "--dir" && (dirAt < 0 || i !== dirAt + 1));
  const servers = named.length > 0 ? named : readdirSync(dir).filter((name) => name.endsWith(".mjs")).map((name) => name.slice(0, -".mjs".length)).sort();
  if (servers.length === 0) throw new Error(`no Worker bundle in ${dir}: run scripts/workers.ts first`);

  const empty = mkdtempSync(join(tmpdir(), "workers-empty-"));
  writeFileSync(join(empty, "empty.mjs"), "export default { fetch: () => new Response('') };\n");
  const failed: string[] = [];
  try {
    for (const server of servers) {
      const bundle = join(dir, `${server}.mjs`);
      if (!existsSync(bundle)) throw new Error(`no ${bundle}`);
      const config = JSON.parse(readFileSync(join(dir, `${server}.json`), "utf8")) as WorkerConfig;
      if (needsMiniflare(config)) {
        const run = await startMiniflare(server, bundle, config);
        try {
          const result = await smoke(server, run.port);
          const bindings = [...(config.r2_buckets ?? []).map((b) => `R2 ${b.name}`), ...(config.d1_databases ?? []).map((b) => `D1 ${b.name}`)].join(", ");
          console.log(`${server} in Miniflare (${run.date}${run.date === config.compatibility_date ? "" : `, the date of Miniflare's workerd, older than worker.json's ${config.compatibility_date}`}, ${config.compatibility_flags.join(" ")}; ${bindings}): listening and seeded after ${run.startupMs.toFixed(0)} ms`);
          for (const line of result.lines) console.log(`  ${line}`);
          if (!result.ok) {
            failed.push(server);
            console.log(run.log.join("\n"));
          }
        } finally {
          await run.stop();
        }
        continue;
      }
      const baseline = await timed("empty.mjs", join(empty, "empty.mjs"), { compatibility_date: config.compatibility_date, compatibility_flags: config.compatibility_flags }, {});
      baseline.child.kill();
      const run = await timed(config.main_module, bundle, config, smokeEnv(server));
      try {
        const result = await smoke(server, run.port);
        const paced = await pacedChecks(server, bundle, config);
        const objects = (config.durable_objects ?? []).map((binding) => `${binding.name} = ${binding.class_name}`).join(", ");
        console.log(
          `${server} in workerd (${config.compatibility_date}, ${config.compatibility_flags.join(" ")}${objects ? `; Durable Objects ${objects}` : ""}): listening after ${run.startupMs.toFixed(0)} ms, an empty Worker after ${baseline.startupMs.toFixed(0)} ms`,
        );
        for (const line of [...result.lines, ...paced.lines]) console.log(`  ${line}`);
        if (!result.ok || !paced.ok) {
          failed.push(server);
          console.log(run.log.join(""));
        }
      } finally {
        run.child.kill();
        rmSync(run.dir, { recursive: true, force: true });
        rmSync(baseline.dir, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
  if (failed.length > 0) throw new Error(`the Worker smoke failed for ${failed.join(", ")}`);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
