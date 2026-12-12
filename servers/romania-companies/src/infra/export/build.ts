import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { asAppError } from "../../domain/errors.js";
import type { BuildRunner } from "../build/child.js";
import { type Catalogue } from "../catalogue.js";
import { makeData } from "../data.js";
import type { Download } from "../files.js";
import { type D1Pointer, exportD1 } from "./d1.js";
import { diffD1 } from "./diff.js";
import { type Files, stabilize } from "./stable.js";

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
  /**
   * The builds the database holds (each the `state` of an earlier run): with
   * them the ids stay theirs and the export is a diff that writes only what
   * changed; without, every row (the first load).
   */
  readonly previous?: readonly Files[];
};

export type BuildExportResult = { readonly changed: false; readonly fingerprints: Required<Fingerprints> } | { readonly changed: true; readonly pointer: D1Pointer };

/**
 * The catalogue is read first (two small requests); a run whose fingerprints
 * equal the live pointer's ends there. Otherwise the server's own refresh
 * downloads and builds the two files into `stateDir`, they are copied with
 * stable ids into `out/state` (what the database holds once this is applied,
 * kept for the next run), and exported to `out`: whole, or as a diff against
 * `previous`. A source that failed to build fails the run, even when an older file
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
  await mkdir(join(options.out, "state"), { recursive: true });
  const next: Files = { onrc: join(options.out, "state", "onrc.sqlite"), mf: join(options.out, "state", "mf.sqlite") };
  const previous = options.previous ?? [];
  await stabilize({ onrc: join(options.stateDir, "onrc.sqlite"), mf: join(options.stateDir, "mf.sqlite") }, previous, next, (stage) => options.progress?.(`stable ids: ${stage}`, 0));
  const shared = {
    out: options.out,
    ...(options.maxFileBytes !== undefined ? { maxFileBytes: options.maxFileBytes } : {}),
    ...(options.progress !== undefined ? { progress: options.progress } : {}),
  };
  const pointer = previous.length > 0 ? await diffD1({ ...shared, next, previous }) : await exportD1({ ...shared, onrc: next.onrc, mf: next.mf });
  return { changed: true, pointer };
};
