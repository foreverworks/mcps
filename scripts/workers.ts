/**
 * Builds the Cloudflare Worker of every server that has one (`src/worker.ts`):
 * one ES module per server, `<server>.mjs`, with everything it imports inside
 * it, beside the server's worker config `<server>.json` and a `SHA256SUMS` of
 * both, ready to be published as release assets and pinned by their digest
 * (docs/configuration.md, A public server on Cloudflare Workers).
 *
 *   npx tsx scripts/workers.ts [--out <dir>] [server ...]
 *
 * Built toolkit only (`npm run build` first): the entry imports
 * `@foreverworks/mcp-kit/worker` from its dist. The bundler is esbuild, pinned
 * in the root package.json, with the conditions workerd resolves (`workerd`,
 * `worker`, `browser`), so the SDK's Workers shims are the ones bundled. Node's
 * built-in modules stay imports, which workerd provides under nodejs_compat;
 * a bundle that imports one a public server must never run (an HTTP server, a
 * child process) or carries undici fails the build, as does a bundle that
 * comes out different when built again from the same input.
 *
 * The worker config is the server's `worker.json`, published as it is:
 * `main_module` (the bundle's name), `compatibility_date` and
 * `compatibility_flags`, which a deployment (OpenTofu's cloudflare_worker,
 * or wrangler) reads instead of repeating them, and, for a server that paces
 * an upstream, `durable_objects`: each Durable Object namespace binding the
 * Worker takes, by its `name` and the `class_name` the module exports for it
 * (the build checks that it does), and, for a server whose data is built
 * outside the Worker and read from Cloudflare storage (mcp-kit's workerData.ts),
 * `r2_buckets` and `d1_databases`: each a list of `{ "name": <identifier> }`,
 * the binding's name in `env`, no ids (a deployment maps names to resources).
 * No name may be used twice across all the bindings. Every public server declares
 * `analytics_engine_datasets`: `[{ "name": "MCP_USAGE", "dataset": "mcp_usage" }]`,
 * the Analytics Engine dataset its usage points go to (mcp-kit's serve/usage.ts),
 * by its binding name and the dataset's own name, which a deployment binds as
 * it is. The date may be no later than
 * the pinned workerd supports, which is the date the smoke runs at
 * (scripts/workers-smoke.ts).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { build } from "esbuild";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** A Durable Object namespace binding the Worker takes: its name in `env`, and the class the module exports for it. */
export type DurableObjectBinding = { readonly name: string; readonly class_name: string };

/** An R2 bucket or a D1 database binding the Worker takes: its name in `env`. */
export type StorageBinding = { readonly name: string };

/** An Analytics Engine dataset binding the Worker takes: its name in `env`, and the name of the dataset it writes to. */
export type AnalyticsBinding = { readonly name: string; readonly dataset: string };

/** What a server's worker.json holds: the settings a deployment of the bundle needs. */
export type WorkerConfig = {
  readonly main_module: string;
  readonly compatibility_date: string;
  readonly compatibility_flags: readonly string[];
  readonly durable_objects?: readonly DurableObjectBinding[];
  readonly r2_buckets?: readonly StorageBinding[];
  readonly d1_databases?: readonly StorageBinding[];
  readonly analytics_engine_datasets?: readonly AnalyticsBinding[];
};

/**
 * Names the kit reads from `env` for itself: the Rate Limiting bindings a
 * deployment adds (never declared here), the pacer's Durable Object namespace
 * (a durable_objects binding only), the data bucket (an r2_buckets binding only)
 * and the usage dataset (an analytics_engine_datasets binding only).
 */
const RESERVED: Readonly<Record<string, "durable_objects" | "r2_buckets" | "analytics_engine_datasets" | undefined>> = {
  MCP_RATE_LIMITER: undefined,
  MCP_SHARED_RATE_LIMITER: undefined,
  MCP_PACER: "durable_objects",
  MCP_DATA: "r2_buckets",
  MCP_USAGE: "analytics_engine_datasets",
};

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** worker.json's `durable_objects`, checked: a list of bindings, each a name and a class, with no name twice. */
const durableObjectsOf = (server: string, raw: unknown): readonly DurableObjectBinding[] => {
  const at = `servers/${server}/worker.json: durable_objects`;
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${at} is not a list of bindings`);
  const bindings = raw.map((entry: unknown, i): DurableObjectBinding => {
    const binding = entry as Partial<Record<keyof DurableObjectBinding, unknown>> | null;
    const keys = Object.keys(binding ?? {}).sort();
    if (keys.join() !== "class_name,name") throw new Error(`${at}[${i}] has ${keys.join(", ") || "nothing"}: each holds exactly name and class_name`);
    if (typeof binding?.name !== "string" || !IDENTIFIER.test(binding.name) || typeof binding.class_name !== "string" || !IDENTIFIER.test(binding.class_name)) throw new Error(`${at}[${i}]: name and class_name are identifiers`);
    return { name: binding.name, class_name: binding.class_name };
  });
  const names = bindings.map((b) => b.name);
  if (new Set(names).size !== names.length) throw new Error(`${at} binds a name twice`);
  return bindings;
};

/** worker.json's `r2_buckets` or `d1_databases`, checked: a list of bindings, each exactly a name. */
const storageOf = (server: string, field: "r2_buckets" | "d1_databases", raw: unknown): readonly StorageBinding[] => {
  const at = `servers/${server}/worker.json: ${field}`;
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${at} is not a list of bindings`);
  return raw.map((entry: unknown, i): StorageBinding => {
    const binding = entry as Partial<Record<keyof StorageBinding, unknown>> | null;
    const keys = Object.keys(binding ?? {}).sort();
    if (keys.join() !== "name") throw new Error(`${at}[${i}] has ${keys.join(", ") || "nothing"}: each holds exactly name`);
    if (typeof binding?.name !== "string" || !IDENTIFIER.test(binding.name)) throw new Error(`${at}[${i}]: name is an identifier`);
    return { name: binding.name };
  });
};

/** worker.json's `analytics_engine_datasets`, checked: a list of bindings, each a name and a dataset name (a table name in SQL, so lower case, digits and underscores). */
const datasetsOf = (server: string, raw: unknown): readonly AnalyticsBinding[] => {
  const at = `servers/${server}/worker.json: analytics_engine_datasets`;
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${at} is not a list of bindings`);
  return raw.map((entry: unknown, i): AnalyticsBinding => {
    const binding = entry as Partial<Record<keyof AnalyticsBinding, unknown>> | null;
    const keys = Object.keys(binding ?? {}).sort();
    if (keys.join() !== "dataset,name") throw new Error(`${at}[${i}] has ${keys.join(", ") || "nothing"}: each holds exactly name and dataset`);
    if (typeof binding?.name !== "string" || !IDENTIFIER.test(binding.name)) throw new Error(`${at}[${i}]: name is an identifier`);
    if (typeof binding.dataset !== "string" || !/^[a-z][a-z0-9_]*$/.test(binding.dataset)) throw new Error(`${at}[${i}]: dataset is a name of lower case letters, digits and underscores`);
    return { name: binding.name, dataset: binding.dataset };
  });
};

/** Node's modules a public server's bundle must not import: nothing it runs listens, spawns or opens a raw socket pool of its own. */
export const FORBIDDEN_IMPORTS: readonly string[] = ["http", "https", "http2", "child_process", "worker_threads", "cluster"].flatMap((name) => [name, `node:${name}`]);

/** Packages a bundle must not carry: undici is the Node listener's HTTP client tuning (serve/egress.ts), never a Worker's. */
export const FORBIDDEN_PACKAGES: readonly string[] = ["undici"];

/** The newest compatibility date the pinned workerd supports: its version is `1.<YYYYMMDD>.<n>`. */
export const workerdDateOf = (version: string): string => {
  const match = /^1\.(\d{4})(\d{2})(\d{2})\.\d+$/.exec(version);
  if (match === null) throw new Error(`workerd ${version} is not a version that names its date`);
  return `${match[1]}-${match[2]}-${match[3]}`;
};

/** A server's worker.json, checked: its module is `<server>.mjs`, its date a date no later than `newest`, its flags names. */
export const workerConfigOf = (server: string, raw: unknown, newest: string): WorkerConfig => {
  const config = raw as Partial<Record<keyof WorkerConfig, unknown>> | null;
  const keys = Object.keys(config ?? {}).sort();
  const wanted = ["compatibility_date", "compatibility_flags", "main_module"];
  const optional = ["durable_objects", "r2_buckets", "d1_databases", "analytics_engine_datasets"];
  if (keys.filter((key) => !optional.includes(key)).join() !== wanted.join()) {
    throw new Error(`servers/${server}/worker.json has ${keys.join(", ") || "nothing"}: it holds exactly ${wanted.join(", ")}, and ${optional.join(", ")} if the Worker takes any`);
  }
  if (config?.main_module !== `${server}.mjs`) throw new Error(`servers/${server}/worker.json: main_module is ${String(config?.main_module)}, not ${server}.mjs`);
  const date = config.compatibility_date;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`servers/${server}/worker.json: compatibility_date is not a date`);
  if (date > newest) throw new Error(`servers/${server}/worker.json: compatibility_date ${date} is later than ${newest}, the newest the pinned workerd supports`);
  const flags = config.compatibility_flags;
  if (!Array.isArray(flags) || !flags.every((flag) => typeof flag === "string" && /^[a-z0-9_]+$/.test(flag))) throw new Error(`servers/${server}/worker.json: compatibility_flags is not a list of flag names`);
  if (!flags.includes("nodejs_compat")) throw new Error(`servers/${server}/worker.json: compatibility_flags must include nodejs_compat (the Worker reads its variables from process.env)`);
  const result: WorkerConfig = {
    main_module: config.main_module,
    compatibility_date: date,
    compatibility_flags: flags as readonly string[],
    ...(config.durable_objects === undefined ? {} : { durable_objects: durableObjectsOf(server, config.durable_objects) }),
    ...(config.r2_buckets === undefined ? {} : { r2_buckets: storageOf(server, "r2_buckets", config.r2_buckets) }),
    ...(config.d1_databases === undefined ? {} : { d1_databases: storageOf(server, "d1_databases", config.d1_databases) }),
    ...(config.analytics_engine_datasets === undefined ? {} : { analytics_engine_datasets: datasetsOf(server, config.analytics_engine_datasets) }),
  };
  // One namespace for every kind of binding: `env` holds them all by name.
  const names = [...(result.durable_objects ?? []), ...(result.r2_buckets ?? []), ...(result.d1_databases ?? []), ...(result.analytics_engine_datasets ?? [])].map((binding) => binding.name);
  for (const [field, bindings] of [
    ["durable_objects", result.durable_objects],
    ["r2_buckets", result.r2_buckets],
    ["d1_databases", result.d1_databases],
    ["analytics_engine_datasets", result.analytics_engine_datasets],
  ] as const) {
    const clash = (bindings ?? []).find((binding) => binding.name in RESERVED && RESERVED[binding.name] !== field);
    if (clash !== undefined) {
      const only = RESERVED[clash.name];
      throw new Error(`servers/${server}/worker.json: ${field} binds ${clash.name}, a name the kit reads for itself${only === undefined ? " (a deployment's Rate Limiting binding, never declared here)" : `, only ever as a ${only} binding`}`);
    }
  }
  const twice = names.find((name, i) => names.indexOf(name) !== i);
  if (twice !== undefined) throw new Error(`servers/${server}/worker.json binds the name ${twice} twice`);
  return result;
};

/** The lines sha256sum prints for these files, in name order, so the file is the same for the same bytes. */
export const sha256Sums = (files: ReadonlyMap<string, Uint8Array>): string =>
  [...files]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, bytes]) => `${createHash("sha256").update(bytes).digest("hex")}  ${name}\n`)
    .join("");

/** Every server with a Worker entry, by folder name. */
export const workerServers = (): readonly string[] =>
  readdirSync(join(ROOT, "servers"))
    .filter((name) => existsSync(join(ROOT, "servers", name, "src", "worker.ts")))
    .sort();

/** One server's bundle, its bytes, what it imports from outside itself, and what it exports. */
const bundle = async (
  server: string,
  outfile: string,
): Promise<{ readonly bytes: Uint8Array; readonly imports: readonly string[]; readonly packages: readonly string[]; readonly exports: readonly string[] }> => {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: [`servers/${server}/src/worker.ts`],
    outfile,
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2024",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["module", "main"],
    // Node's modules, as workerd provides them under nodejs_compat; and the runtime's own.
    external: ["node:*", "cloudflare:*", ...builtinModules],
    loader: { ".png": "binary" },
    // A CommonJS dependency (proper-lockfile, graceful-fs) calls require("path"): esbuild's ESM shim cannot, workerd's node:module can.
    banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
    metafile: true,
    logLevel: "warning",
  });
  const output = Object.values(result.metafile.outputs)[0];
  const imports = [...new Set((output?.imports ?? []).filter((i) => i.external).map((i) => i.path))].sort();
  const packages = [...new Set(Object.keys(output?.inputs ?? {}).flatMap((input) => /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(input)?.[1] ?? []))].sort();
  return { bytes: readFileSync(outfile), imports, packages, exports: [...(output?.exports ?? [])].sort() };
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const outAt = args.indexOf("--out");
  const out = outAt >= 0 ? (args[outAt + 1] ?? "workers") : "workers";
  const named = args.filter((arg, i) => arg !== "--out" && i !== outAt + 1);
  const available = workerServers();
  const unknown = named.filter((server) => !available.includes(server));
  if (unknown.length > 0) throw new Error(`no Worker entry (src/worker.ts) for ${unknown.join(", ")}`);
  const servers = named.length > 0 ? named : available;
  if (servers.length === 0) throw new Error("no server has a Worker entry (src/worker.ts)");
  const newest = workerdDateOf((JSON.parse(readFileSync(join(ROOT, "node_modules/workerd/package.json"), "utf8")) as { readonly version: string }).version);

  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const again = mkdtempSync(join(tmpdir(), "workers-"));
  const assets = new Map<string, Uint8Array>();
  try {
    for (const server of servers) {
      const configText = readFileSync(join(ROOT, "servers", server, "worker.json"));
      const config = workerConfigOf(server, JSON.parse(configText.toString("utf8")) as unknown, newest);
      const built = await bundle(server, join(out, `${server}.mjs`));
      const missing = (config.durable_objects ?? []).filter((binding) => !built.exports.includes(binding.class_name));
      if (missing.length > 0) throw new Error(`${server}: worker.json binds ${missing.map((b) => `${b.name} to the class ${b.class_name}`).join(", ")}, which the Worker module does not export`);
      const forbidden = built.imports.filter((path) => FORBIDDEN_IMPORTS.includes(path));
      const carried = built.packages.filter((name) => FORBIDDEN_PACKAGES.includes(name));
      if (forbidden.length > 0 || carried.length > 0) throw new Error(`${server}: the Worker bundle imports ${[...forbidden, ...carried].join(", ")}, which a public server on Workers must not run`);
      // The same input gives the same bytes, or a pinned digest could not be checked against a build of the source.
      const rebuilt = await bundle(server, join(again, `${server}.mjs`));
      if (Buffer.compare(Buffer.from(built.bytes), Buffer.from(rebuilt.bytes)) !== 0) throw new Error(`${server}: two builds of the Worker bundle differ`);
      writeFileSync(join(out, `${server}.json`), configText);
      assets.set(`${server}.mjs`, built.bytes);
      assets.set(`${server}.json`, configText);
      const gzip = gzipSync(built.bytes, { level: 9 }).length;
      console.log(`${server}: ${server}.mjs ${built.bytes.length} bytes, ${gzip} gzip; imports ${built.imports.join(" ") || "nothing"}; exports ${built.exports.join(" ")}`);
    }
  } finally {
    rmSync(again, { recursive: true, force: true });
  }
  writeFileSync(join(out, "SHA256SUMS"), sha256Sums(assets));
  console.log(`wrote ${out}/: ${[...assets.keys(), "SHA256SUMS"].join(" ")}`);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
