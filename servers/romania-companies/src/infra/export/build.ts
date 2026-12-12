import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { asAppError } from "../../domain/errors.js";
import type { BuildRunner } from "../build/child.js";
import { type Catalogue } from "../catalogue.js";
import { makeData } from "../data.js";
import type { Download } from "../files.js";
import { type D1Pointer, exportD1 } from "./d1.js";

/** The fingerprints a pointer was built from, as a previous run wrote them to its `source`. */
export type Fingerprints = { readonly onrc?: string; readonly mf?: string };

export type BuildExportOptions = {
  readonly out: string;
  /** The live pointer, parsed: when both sources' fingerprints still match the catalogue, nothing is downloaded or written. */
  readonly current?: { readonly source?: Readonly<Record<string, Readonly<Record<string, string>> | undefined>> };
  /** Where the downloads and the two SQLite files are built; kept for the next run when it already exists. */
  readonly stateDir: string;
  readonly catalogue: Catalogue;
  readonly download: Download;
  readonly runBuild: BuildRunner;
  readonly now?: () => number;
  readonly maxFileBytes?: number;
  readonly progress?: (stage: string, rows: number) => void;
};

export type BuildExportResult = { readonly changed: false; readonly fingerprints: Required<Fingerprints> } | { readonly changed: true; readonly pointer: D1Pointer };

/**
 * The catalogue is read first (two small requests); a run whose fingerprints
 * equal the live pointer's ends there. Otherwise the server's own refresh
 * downloads and builds the two files into `stateDir`, and they are exported to
 * `out`. A source that failed to build fails the run, even when an older file
 * is still in `stateDir`.
 */
export const buildExport = async (options: BuildExportOptions): Promise<BuildExportResult> => {
  const [snapshot, listed] = [await options.catalogue.onrc(), await options.catalogue.mf()];
  const fingerprints = { onrc: snapshot.fingerprint, mf: listed.fingerprint };
  const live = options.current?.source;
  if (live !== undefined && live["onrc"]?.["fingerprint"] === fingerprints.onrc && live["mf"]?.["fingerprint"] === fingerprints.mf) return { changed: false, fingerprints };

  await mkdir(options.stateDir, { recursive: true });
  const data = makeData({ stateDir: options.stateDir, catalogue: options.catalogue, download: options.download, runBuild: options.runBuild, now: options.now ?? Date.now, refresh: false });
  try {
    await data.refreshNow();
    const status = await data.status();
    for (const source of ["onrc", "mf"] as const) {
      const s = status[source];
      if (s.error !== undefined || !s.loaded) throw new Error(`the ${source} data was not built: ${s.error ?? "no file"}`);
      if (s.meta?.["fingerprint"] !== fingerprints[source]) throw new Error(`the ${source} data is not the catalogue's current one`);
    }
  } catch (thrown) {
    throw new Error(asAppError(thrown)?.message ?? (thrown instanceof Error ? thrown.message : String(thrown)));
  } finally {
    data.stop();
  }
  await rm(options.out, { recursive: true, force: true });
  const pointer = await exportD1({
    onrc: join(options.stateDir, "onrc.sqlite"),
    mf: join(options.stateDir, "mf.sqlite"),
    out: options.out,
    ...(options.maxFileBytes !== undefined ? { maxFileBytes: options.maxFileBytes } : {}),
    ...(options.progress !== undefined ? { progress: options.progress } : {}),
  });
  return { changed: true, pointer };
};
