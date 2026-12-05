/**
 * The server wired to fakes for the tests: a data.gov.ro that answers
 * package_search from the cut fixtures and serves their files, builds that run
 * in this process into a temporary state directory, and an ANAF whose answers a
 * test sets. Nothing here reaches a network. See scripts/cut-fixtures.ts for
 * how the fixtures are made; every name, number and amount in them is invented.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { connectInMemory, guard, McpServer } from "@foreverworks/mcp-kit";

import { buildDeps } from "../src/composition.js";
import { fail } from "../src/domain/errors.js";
import { inProcess } from "../src/infra/build/child.js";
import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";

export const FIXTURES = new URL("./fixtures/", import.meta.url);
const fixture = (name: string): string => readFileSync(new URL(name, FIXTURES), "utf8");

export const CKAN_ONRC = fixture("ckan-onrc.json");
export const CKAN_MF = fixture("ckan-mf.json");
/** Every downloadable URL of the catalogue, and the fixture file behind it. */
export const FILE_OF: Readonly<Record<string, string>> = JSON.parse(fixture("files.json")) as Record<string, string>;

/** 2026-12-10 12:00 in Bucharest, a Thursday: a month after the register snapshot, and the newest statements are for 2025. */
export const NOW = Date.UTC(2026, 11, 10, 10, 0, 0);

/** What the fake ANAF answers; a test replaces what it needs. */
export type AnafScript = {
  /** The body of the registry's answer for a POST; receives the codes and the day asked. */
  vat: (asked: readonly { cui: number; data: string }[]) => { found?: unknown[]; notFound?: unknown[] } | Response;
  /** The body of the balance-sheet service's answer, as JSON text, or a Response; receives the year and the code. */
  bilant: (year: number, cui: number) => string | Response;
};

export const noAnaf: AnafScript = {
  vat: (asked) => ({ found: [], notFound: asked.map((a) => a.cui) }),
  bilant: () => new Response("{}", { status: 200 }),
};

export type Gate = { readonly open: () => void; readonly wait: Promise<void> };
export const gate = (): Gate => {
  let open = (): void => undefined;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { open, wait };
};

export type Options = {
  readonly anaf?: Partial<AnafScript>;
  /** Downloads wait for this before they start. */
  readonly hold?: Gate;
  /** Paths of files the fake data.gov.ro answers with an error instead, by status. */
  readonly failing?: Readonly<Record<string, number>>;
  /** The catalogue's answers, to cut short or break. */
  readonly ckan?: { readonly onrc?: string; readonly mf?: string };
  /** Whether to run the data's first refresh before connecting (the default) or leave it to the first tool call. */
  readonly built?: boolean;
};

/** A temporary state directory per test, removed at the end of the file. */
const dirs: string[] = [];
export const cleanup = (): void => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
};

export const connected = async (options: Options = {}) => {
  const clock = { t: NOW };
  const stateDir = mkdtempSync(join(tmpdir(), "romania-companies-test-"));
  dirs.push(stateDir);
  /** The catalogue's answers and the downloads that fail: a test changes them to publish something new or break a file. */
  const ckan = { onrc: options.ckan?.onrc ?? CKAN_ONRC, mf: options.ckan?.mf ?? CKAN_MF };
  const failing: Record<string, number> = { ...options.failing };
  const catalogueAsked: string[] = [];
  const downloaded: string[] = [];
  const anafAsked: { path: string; body?: unknown }[] = [];
  const script: AnafScript = { ...noAnaf, ...options.anaf };

  const catalogueFetch = (async (input: Parameters<typeof globalThis.fetch>[0]) => {
    const url = new URL(String(input));
    catalogueAsked.push(`${url.pathname}?${url.searchParams.toString()}`);
    if (url.origin !== "https://data.gov.ro" || url.pathname !== "/api/3/action/package_search") return new Response("not found", { status: 404 });
    const fq = url.searchParams.get("fq") ?? "";
    const body = fq.includes("organization:onrc") ? ckan.onrc : fq.includes("organization:mfp") ? ckan.mf : undefined;
    return body === undefined ? new Response("not found", { status: 404 }) : new Response(body, { headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;

  const download = async (url: string, path: string): Promise<void> => {
    downloaded.push(url);
    await options.hold?.wait;
    const status = failing[url];
    if (status !== undefined) return fail({ kind: "api", service: "data.gov.ro", status, message: `${url} answered ${status}` });
    const file = FILE_OF[url];
    if (file === undefined) return fail({ kind: "api", service: "data.gov.ro", status: 404, message: `${url} answered 404` });
    await copyFile(new URL(file, FIXTURES), path);
  };

  const anafFetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== "https://webservicesp.anaf.ro") return new Response("not found", { status: 404 });
    if (url.pathname === "/api/PlatitorTvaRest/v9/tva") {
      const asked = JSON.parse(String(init?.body ?? "[]")) as { cui: number; data: string }[];
      anafAsked.push({ path: url.pathname, body: asked });
      const answer = script.vat(asked);
      return answer instanceof Response ? answer : Response.json(answer);
    }
    if (url.pathname === "/bilant") {
      const year = Number(url.searchParams.get("an"));
      const cui = Number(url.searchParams.get("cui"));
      anafAsked.push({ path: `${url.pathname}?an=${year}&cui=${cui}` });
      const answer = script.bilant(year, cui);
      return answer instanceof Response ? answer : new Response(answer, { headers: { "content-type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;

  const { deps, registry } = buildDeps({
    now: () => clock.t,
    stateDir,
    catalogue: { fetch: catalogueFetch },
    download,
    runBuild: inProcess,
    anaf: { fetch: anafFetch, sleep: async () => undefined },
    refresh: false,
  });
  if (options.built !== false) await deps.data.refreshNow();

  const server = new McpServer({ name: "romania-companies", version: "test" });
  registerAll(guard(server, { service: "romania-companies", policy: POLICY, log: () => undefined }), deps, registry);
  const client = await connectInMemory(server);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw = async (name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean; body: any }> => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = result.content[0]?.text ?? "";
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { text, isError: result.isError === true, body };
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => (await raw(name, args)).body;
  /** Lets the data's background look at the catalogue (every tool call starts one) finish before the state directory goes. */
  const settle = async (): Promise<void> => deps.data.refreshNow();
  return { call, raw, client, deps, registry, clock, stateDir, ckan, failing, catalogueAsked, downloaded, anafAsked, settle, server };
};
