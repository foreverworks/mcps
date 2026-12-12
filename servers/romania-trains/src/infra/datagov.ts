import { liveFetch, makeHttp, mapWithConcurrency, type HttpFailure, type HttpOptions, type HttpRequest } from "@foreverworks/mcp-kit";

import type { Failure, Loaded, Skipped, TimetablePort } from "../app/ports.js";
import { asAppError, drift, fail, notFound } from "../domain/errors.js";
import { networkOf } from "../domain/network.js";
import type { Operator, Timetable } from "../domain/timetable.js";
import { USER_AGENT } from "./userAgent.js";
import { type ParsedFile, timetableIn } from "./xml.js";

/**
 * Infofer's timetables on data.gov.ro, Romania's open data portal (CKAN),
 * read 2026-12-03. The organisation `sc-informatica-feroviara-sa` holds one
 * dataset per passenger operator; each dataset holds one XML resource per
 * timetable year, named like "Mers tren - SNTFC 2026-2027". The list of
 * operators is never written here: it is whatever the catalogue holds that
 * has a file for the current or the next timetable year. Datasets of
 * operators that stopped publishing (Regiotrans Brașov, Calea Ferată din
 * Moldova) are reported as skipped.
 *
 * A timetable year runs from the second Sunday of December to the Saturday
 * before the next one, so in December two files can matter: the year ending
 * and the one starting. Every file whose year range ends this calendar year
 * or later is read, and one whose validity (its Mt element) is over is
 * dropped.
 *
 * The whole set is about 20 MB of XML a year; it is read on first use and
 * kept in memory. The catalogue is read again every six hours, and a file is
 * downloaded again only when its address or its last_modified changed.
 */
export const DATA_GOV_BASE = "https://data.gov.ro";
export const ORGANISATION = "sc-informatica-feroviara-sa";
export { USER_AGENT };

const REFRESH_MS = 6 * 3_600_000;
const RETRY_MS = 15 * 60_000;

const failureFor = (failure: HttpFailure): never => {
  switch (failure.kind) {
    case "transport":
      return fail({ kind: "api", status: 0, message: failure.message });
    case "outcome_unknown":
    case "rate_limited":
      return fail({ kind: "api", status: failure.status, message: failure.message });
    case "rejected":
      return failure.status === 404 ? fail(notFound(failure.message)) : fail({ kind: "api", status: failure.status, message: failure.message });
  }
};

type CkanResource = { readonly id?: string; readonly name?: string; readonly url?: string; readonly last_modified?: string | null; readonly created?: string };
type CkanDataset = {
  readonly name?: string;
  readonly title?: string;
  readonly license_title?: string;
  readonly license_url?: string;
  readonly resources?: readonly CkanResource[];
};
type CkanSearch = { readonly success?: boolean; readonly result?: { readonly results?: readonly CkanDataset[] } };

/** "Mers tren - SNTFC \"CFR Calatori\" S.A." is SNTFC "CFR Calatori" S.A. */
const operatorName = (title: string): string => title.replace(/^\s*mers\s+tren\s*[-_:]\s*/i, "").trim() || title;

/** The timetable year a resource is for, from its name or address: "2026-2027" is [2026, 2027]. */
export const yearsOf = (resource: CkanResource): readonly [number, number] | undefined => {
  for (const text of [resource.name ?? "", resource.url ?? ""]) {
    const m = /(20\d\d)\s*[-_]\s*(20\d\d)/.exec(text);
    if (m !== null && Number(m[2]) === Number(m[1]) + 1) return [Number(m[1]), Number(m[2])];
  }
  return undefined;
};

/** A timetable file the catalogue lists for a year in force or coming: whose it is, where, what it is called and when it last changed. */
export type Wanted = { readonly operator: Operator; readonly name: string; readonly url: string; readonly modified: string };

/** The catalogue read for one day: the files worth reading, and the operators with none. */
export type Catalogue = { readonly wanted: readonly Wanted[]; readonly skipped: readonly Skipped[] };

/** Reads the organisation's datasets and picks, for each operator, the files for the current or a later timetable year. */
export const catalogueOf = async (catalogue: HttpRequest, base: string, day: string): Promise<Catalogue> => {
  const search = await catalogue<CkanSearch>(`${base}/api/3/action/package_search`, { query: { fq: `organization:${ORGANISATION}`, rows: 1000 } });
  const datasets = (search.success === true ? search.result?.results : undefined) ?? fail(drift("data.gov.ro's package_search answered without a result list"));
  const year = Number(day.slice(0, 4));
  const skipped: Skipped[] = [];
  const wanted: Wanted[] = [];
  for (const dataset of datasets) {
    const id = dataset.name ?? "";
    const operator: Operator = {
      id,
      name: operatorName(dataset.title ?? id),
      licence: dataset.license_title ?? "see the dataset",
      licenceUrl: dataset.license_url || undefined,
      datasetUrl: `${DATA_GOV_BASE}/dataset/${id}`,
    };
    const current = (dataset.resources ?? []).filter((r) => {
      const years = yearsOf(r);
      return years !== undefined && years[1] >= year && typeof r.url === "string" && r.url !== "";
    });
    if (current.length === 0) {
      const years = (dataset.resources ?? []).map(yearsOf).filter((y) => y !== undefined);
      const latest = years.sort((a, b) => b[1] - a[1])[0];
      skipped.push({ operator, reason: latest === undefined ? "no timetable file in the dataset" : `latest timetable published is ${latest[0]}-${latest[1]}` });
      continue;
    }
    for (const resource of current) wanted.push({ operator, name: resource.name ?? resource.url ?? "", url: resource.url ?? "", modified: resource.last_modified ?? resource.created ?? "" });
  }
  return { wanted, skipped };
};

/** The catalogue as the builder reads it, before it downloads any file. */
export const readCatalogue = (day: string, { fetch: injected, base = DATA_GOV_BASE, ...options }: DataGovOptions = {}): Promise<Catalogue> =>
  catalogueOf(
    makeHttp({ service: "data.gov.ro", isRetryable: (status) => status === 429 || status >= 500, fail: failureFor, attempts: 2, timeoutMs: 30_000, headers: { "user-agent": USER_AGENT }, fetch: injected ?? liveFetch, ...options }),
    base,
    day,
  );

export type DataGovOptions = HttpOptions & { readonly fetch?: typeof fetch; readonly base?: string };

export const makeDataGov = (now: () => number, today: () => string, { fetch: injected, base = DATA_GOV_BASE, ...options }: DataGovOptions = {}): TimetablePort => {
  const httpWith = (timeoutMs: number, attempts: number): HttpRequest =>
    makeHttp({
      service: "data.gov.ro",
      isRetryable: (status) => status === 429 || status >= 500,
      fail: failureFor,
      attempts,
      timeoutMs,
      headers: { "user-agent": USER_AGENT },
      fetch: injected ?? liveFetch,
      ...options,
    });
  // The catalogue is small: a short wait, so an outage falls back to the last load quickly. A file is up to 15 MB.
  const catalogue = httpWith(30_000, 2);
  const http = httpWith(120_000, 3);
  /** The last file read for each operator's timetable year: a replacement that fails to download keeps it answering. */
  const lastGood = new Map<string, ParsedFile>();
  /** Parsed files by address and last_modified: a refresh that finds nothing new downloads nothing. */
  const parsed = new Map<string, Promise<ParsedFile>>();
  const state: { current?: Promise<Loaded>; settled?: Loaded; at: number } = { at: 0 };

  const load = async (): Promise<Loaded> => {
    const checkedAt = now();
    const day = today();
    const { wanted, skipped } = await catalogueOf(catalogue, base, day);
    const failures: Failure[] = [];
    const timetables: Timetable[] = [];
    await mapWithConcurrency(wanted, 4, async ({ operator, name, url, modified }) => {
      const key = `${url}#${modified}`;
      const file = parsed.get(key) ?? http<string>(url, { as: "text" }).then((text) => timetableIn(text, operator, name));
      if (!parsed.has(key)) {
        parsed.set(key, file);
        file.catch(() => parsed.delete(key));
      }
      const slot = `${operator.id}#${name}`;
      try {
        const f = await file.then(
          (fresh) => {
            lastGood.set(slot, fresh);
            return fresh;
          },
          (thrown: unknown) => {
            const older = lastGood.get(slot);
            if (older === undefined) throw thrown;
            failures.push({ operator, resource: name, message: `${asAppError(thrown)?.message ?? String(thrown)}; answering from the copy read earlier` });
            return older;
          },
        );
        if (f.validTo < day) return;
        timetables.push({ operator, validFrom: f.validFrom, validTo: f.validTo, exportedOn: f.exportedOn, resourceName: name, resourceUrl: url, trains: f.trains });
      } catch (thrown) {
        const error = asAppError(thrown);
        failures.push({ operator, resource: name, message: error?.message ?? String(thrown) });
      }
    });
    // Files for years no longer wanted are forgotten.
    const keep = new Set(wanted.map((w) => `${w.url}#${w.modified}`));
    for (const key of parsed.keys()) if (!keep.has(key)) parsed.delete(key);
    if (timetables.length === 0) {
      const first = failures[0];
      fail(first === undefined ? notFound("data.gov.ro holds no Infofer timetable in force today or later") : { kind: "api", status: 0, message: `no timetable could be read: ${first.message}` });
    }
    timetables.sort((a, b) => a.operator.name.localeCompare(b.operator.name) || a.validFrom.localeCompare(b.validFrom));
    return { network: networkOf(timetables), timetables, skipped, failures, checkedAt };
  };

  return {
    loaded: async () => {
      if (state.current === undefined || now() - state.at >= REFRESH_MS) {
        state.at = now();
        const attempt = load();
        state.current = attempt;
        attempt.then(
          (l) => {
            state.settled = l;
            // A file that failed is tried again soon, not after a whole refresh period.
            if (l.failures.length > 0) state.at = now() - REFRESH_MS + RETRY_MS;
          },
          () => (state.at = 0),
        );
        try {
          return await attempt;
        } catch (thrown) {
          const older = state.settled;
          if (older === undefined) throw thrown;
          // A failed refresh keeps the last good load answering, and says so.
          // Tried again after RETRY_MS rather than after a full refresh period.
          const stale: Loaded = { ...older, stale: `the last refresh failed (${asAppError(thrown)?.message ?? String(thrown)}); answering from the catalogue read earlier` };
          state.current = Promise.resolve(stale);
          state.at = now() - REFRESH_MS + RETRY_MS;
          return stale;
        }
      }
      return state.current;
    },
    peek: () => state.settled,
  };
};
