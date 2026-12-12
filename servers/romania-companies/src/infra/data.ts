import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { mapWithConcurrency } from "@foreverworks/mcp-kit";

import type { DataPort, SourceStatus } from "../app/ports.js";
import { asAppError } from "../domain/errors.js";
import type { BuildRunner } from "./build/child.js";
import { dataHeader, type MfSheet, specOf } from "./build/mf.js";
import type { OnrcFiles } from "./build/onrc.js";
import type { Catalogue, MfCatalogue, Resource } from "./catalogue.js";
import { type Download, headOf, readTextGuessing } from "./files.js";
import { ALIAS, nodeSql } from "./sql/node.js";
import type { Source } from "./sql/port.js";

/**
 * The two open-data sources, each kept as one SQLite file in the state
 * directory and rebuilt whole when data.gov.ro publishes something new:
 * `onrc.sqlite` from ONRC's monthly register snapshot, `mf.sqlite` from the
 * Ministry of Finance's statements of every year. The catalogue is read every
 * six hours (two small requests); a source is downloaded and rebuilt only when
 * its fingerprint changed, in a child process, into a new file that replaces
 * the old one when it is complete, so the old one answers meanwhile and a
 * failed build changes nothing.
 *
 * Measured 2026-12-05 on the 2026-11-04 snapshot and the 2008 to 2025
 * statements: see the README's "How it works".
 *
 * Queries go through one connection that attaches both files read-only
 * (`o` and `mf`), so a search can join a company to its latest statement.
 */

const CHECK_MS = 6 * 3_600_000;
const RETRY_MS = 30 * 60_000;

export type DataOptions = {
  readonly stateDir: string;
  readonly catalogue: Catalogue;
  readonly download: Download;
  readonly runBuild: BuildRunner;
  readonly now: () => number;
  /** Whether to look for new data on a schedule (on by default; off in tests that build once). */
  readonly refresh?: boolean;
};

export const makeData = (options: DataOptions): DataPort => {
  const { stateDir, catalogue, download, runBuild, now } = options;
  const work = join(stateDir, "work");
  const fileOf = (source: Source): string => join(stateDir, `${source}.sqlite`);
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA query_only = 1");
  const attached = new Set<Source>();
  const alias = (source: Source): string => ALIAS[source];
  const attach = (source: Source): void => {
    if (attached.has(source) || !existsSync(fileOf(source))) return;
    db.exec("PRAGMA query_only = 0");
    db.prepare(`ATTACH DATABASE ? AS ${alias(source)}`).run(fileOf(source));
    db.exec("PRAGMA query_only = 1");
    attached.add(source);
  };
  const detach = (source: Source): void => {
    if (!attached.has(source)) return;
    db.exec(`DETACH DATABASE ${alias(source)}`);
    attached.delete(source);
  };
  const metaOf = (source: Source): Readonly<Record<string, string>> | undefined => {
    if (!attached.has(source)) return undefined;
    const rows = db.prepare(`SELECT key, value FROM ${alias(source)}.meta`).all() as { key: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  };

  const state: Record<Source, { checkedAt?: number; error?: string; building?: { stage: string; rows: number; since: number } }> = { onrc: {}, mf: {} };
  let loop: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let started = false;
  let stopped = false;

  const built = async (source: Source, out: string): Promise<void> => {
    // Stopped while this build ran: the connection is closed, so the file stays where it was built.
    if (stopped) return;
    detach(source);
    await rename(out, fileOf(source));
    attach(source);
  };

  const refreshOnrc = async (): Promise<void> => {
    const snapshot = await catalogue.onrc();
    if (metaOf("onrc")?.["fingerprint"] === snapshot.fingerprint) return;
    const dir = join(work, "onrc");
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    state.onrc.building = { stage: `downloading ${snapshot.dataset}`, rows: 0, since: now() };
    const files: Record<string, string> = {};
    // A failed download stops the others from starting, and the refresh ends only when none is still writing into the directory the next one clears.
    let failure: { readonly thrown: unknown } | undefined;
    await mapWithConcurrency(Object.entries(snapshot.files), 3, async ([name, resource]) => {
      if (failure !== undefined) return;
      const path = join(dir, `${name}.csv`);
      try {
        await download(resource.url, path);
      } catch (thrown) {
        failure ??= { thrown };
        return;
      }
      files[name] = path;
    });
    if (failure !== undefined) throw failure.thrown;
    const out = join(dir, "onrc.sqlite");
    await runBuild(
      { kind: "onrc", files: files as OnrcFiles, out, meta: { dataset: snapshot.dataset, asOf: snapshot.asOf, fingerprint: snapshot.fingerprint, licence: snapshot.licence.title, ...(snapshot.licence.url ? { licenceUrl: snapshot.licence.url } : {}) } },
      dir,
      (stage, rows) => (state.onrc.building = { ...state.onrc.building!, stage, rows }),
    );
    await built("onrc", out);
    await rm(dir, { recursive: true, force: true });
  };

  const refreshMf = async (): Promise<void> => {
    const listed = await catalogue.mf();
    if (metaOf("mf")?.["fingerprint"] === listed.fingerprint) return;
    const dir = join(work, "mf");
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    state.mf.building = { stage: "downloading the financial statements", rows: 0, since: now() };
    const found = await sheetsOf(listed, dir, download);
    const out = join(dir, "mf.sqlite");
    await runBuild(
      { kind: "mf", sheets: found, out, meta: { fingerprint: listed.fingerprint, licences: listed.licences.map((l) => l.title).join("; ") } },
      dir,
      (stage, rows) => (state.mf.building = { ...state.mf.building!, stage, rows }),
    );
    await built("mf", out);
    await rm(dir, { recursive: true, force: true });
  };

  let first = true;
  const refreshAll = async (): Promise<void> => {
    // What a build interrupted by a restart left behind.
    if (first) await rm(work, { recursive: true, force: true });
    first = false;
    for (const [source, refresh] of [
      ["onrc", refreshOnrc],
      ["mf", refreshMf],
    ] as const) {
      if (stopped) return;
      try {
        await refresh();
        state[source] = { checkedAt: now() };
      } catch (thrown) {
        state[source] = { checkedAt: now(), error: asAppError(thrown)?.message ?? (thrown instanceof Error ? thrown.message : String(thrown)) };
      }
    }
  };

  const schedule = (): void => {
    const failed = state.onrc.error !== undefined || state.mf.error !== undefined;
    timer = setTimeout(run, failed ? RETRY_MS : CHECK_MS);
    timer.unref();
  };
  const run = (): void => {
    if (stopped) return;
    loop = refreshAll().finally(() => {
      loop = undefined;
      if (options.refresh !== false && !stopped) schedule();
    });
  };

  const statusOf = (source: Source): SourceStatus => {
    const meta = metaOf(source);
    const s = state[source];
    return {
      loaded: meta !== undefined,
      ...(meta !== undefined ? { meta } : {}),
      ...(s.checkedAt !== undefined ? { checkedAt: s.checkedAt } : {}),
      ...(s.error !== undefined ? { error: s.error } : {}),
      ...(s.building !== undefined && loop !== undefined ? { building: s.building } : {}),
    };
  };

  attach("onrc");
  attach("mf");

  return {
    start: () => {
      if (started) return;
      started = true;
      run();
    },
    refreshNow: async () => {
      if (loop === undefined) run();
      await loop;
    },
    sql: nodeSql(() => db),
    has: (source) => attached.has(source),
    status: async () => ({ onrc: statusOf("onrc"), mf: statusOf("mf") }),
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      db.close();
    },
  };
};

type Found = { data?: { path: string; resource: Resource; codes: readonly string[] }; spec?: readonly { code: string; label: string }[] };

/**
 * For each year and kind, the newest data file and the newest column list,
 * told apart by what they hold (the names do not say which is which). A data
 * file with no column list of its own borrows one with the same codes: the
 * same year's other kinds first, then the nearest year of its own kind, then
 * any year.
 */
export const sheetsOf = async (listed: MfCatalogue, dir: string, download: Download): Promise<MfSheet[]> => {
  const jobs = listed.years.flatMap(({ year, kinds }) => Object.entries(kinds).map(([kind, candidates]) => ({ year, kind, candidates })));
  const found = new Map<string, Found & { year: number; kind: string }>();
  await mapWithConcurrency(jobs, 4, async ({ year, kind, candidates }) => {
    const f: Found & { year: number; kind: string } = { year, kind };
    for (const [i, resource] of candidates.entries()) {
      if (f.data !== undefined && f.spec !== undefined) break;
      const path = join(dir, `${year}-${kind}-${i}`);
      try {
        await download(resource.url, path);
      } catch {
        continue;
      }
      const head = await headOf(path);
      const header = dataHeader(head.split(/\r?\n/)[0] ?? "");
      if (header !== undefined && f.data === undefined) {
        f.data = { path, resource, codes: header.codes.map((c) => c.code) };
        continue;
      }
      if (header === undefined && f.spec === undefined) {
        const spec = specOf(await readTextGuessing(path));
        if (spec.length > 0) f.spec = spec;
      }
      await rm(path, { force: true });
    }
    found.set(`${year} ${kind}`, f);
  });
  const all = [...found.values()];
  const sameCodes = (spec: readonly { code: string }[], codes: readonly string[]): boolean => codes.every((c) => spec.some((s) => s.code === c));
  return all.flatMap((f) => {
    if (f.data === undefined) return [];
    const codes = f.data.codes;
    const labels =
      (f.spec !== undefined && sameCodes(f.spec, codes) ? f.spec : undefined) ??
      all.find((o) => o.year === f.year && o.spec !== undefined && o.spec.length === codes.length && sameCodes(o.spec, codes))?.spec ??
      [...all].filter((o) => o.kind === f.kind && o.spec !== undefined && sameCodes(o.spec, codes)).sort((a, b) => Math.abs(a.year - f.year) - Math.abs(b.year - f.year))[0]?.spec ??
      [...all].filter((o) => o.spec !== undefined && o.spec.length === codes.length && sameCodes(o.spec, codes)).sort((a, b) => Math.abs(a.year - f.year) - Math.abs(b.year - f.year))[0]?.spec ??
      f.spec ??
      [];
    return [{ year: f.year, kind: f.kind, path: f.data.path, labels, source: f.data.resource.url, published: f.data.resource.published }];
  });
};
