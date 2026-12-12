import type { Failure, Loaded, Skipped, TimetablePort } from "../app/ports.js";
import { drift, fail } from "../domain/errors.js";
import { networkOf } from "../domain/network.js";
import type { CalendarRange, Operator, Stop, Timetable, Train } from "../domain/timetable.js";

/**
 * The timetable as one prebuilt object: what a scheduled job reads from
 * data.gov.ro with this server's own code, encoded here, and what a Cloudflare
 * Worker decodes instead of downloading and parsing 20 MB of XML. Pure: bytes
 * in, bytes out, no I/O.
 *
 * The bytes are compact JSON (UTF-8) whose first member is the format id, so a
 * reader that does not know the format refuses before it reads anything else.
 * Everything that repeats is written once and referred to by its index:
 * operators in one table, and each distinct (station code, name) pair in
 * another, so a stop is the small array [station, arrival, departure, metres].
 * Pairs rather than codes alone, because the files spell a station's name
 * differently now and then and the network picks the name most trains give.
 * Gzip, applied by whoever stores the bytes, takes the rest.
 *
 * Measured 2026-12-12 on data.gov.ro's live files (two timetable years: 14
 * timetables, 7 operators, 4159 trains, 60,004 stops, 1699 stations): the
 * XML is about 20 MB, the snapshot 1.9 MB and 0.57 MB gzipped. On Node 26 a
 * decode takes about 40 ms and networkOf about 20 ms; the decoded timetables
 * and their indexes keep about 10 MB of heap, with a peak of about 22 MB
 * while decoding (the Worker's limit is 128 MB).
 */
export const SNAPSHOT_FORMAT = "romania-trains/1";

/** What the catalogue held at the last look, without the indexes built from it. */
export type Snapshot = {
  readonly timetables: readonly Timetable[];
  readonly skipped: readonly Skipped[];
  readonly failures: readonly Failure[];
  readonly checkedAt: number;
};

/** A load without a staleness note: what a snapshot becomes once indexed. */
export type Fresh = Omit<Loaded, "stale">;

type OperatorRow = readonly [id: string, name: string, licence: string, licenceUrl: string | null, datasetUrl: string];
type StopRow = readonly [station: number, arrival: number | null, departure: number | null, metres: number];
type CalendarRow = readonly [from: string, to: string, weekdays: number];
/** validFrom and validTo are null when they are the timetable's own, as they are for nearly every train. */
type TrainRow = readonly [number: string, category: string, operator: number, validFrom: string | null, validTo: string | null, calendar: readonly CalendarRow[] | null, stops: readonly StopRow[]];
type TimetableRow = readonly [operator: number, validFrom: string, validTo: string, exportedOn: string | null, resourceName: string, resourceUrl: string, trains: readonly TrainRow[]];

type Document = {
  readonly format: string;
  readonly checkedAt: number;
  readonly operators: readonly OperatorRow[];
  readonly stations: readonly (readonly [code: string, name: string])[];
  readonly timetables: readonly TimetableRow[];
  readonly skipped: readonly (readonly [operator: number, reason: string])[];
  readonly failures: readonly (readonly [operator: number, resource: string, message: string])[];
};

const operatorRow = (o: Operator): OperatorRow => [o.id, o.name, o.licence, o.licenceUrl ?? null, o.datasetUrl];

const indexer = <K>(key: (k: K) => string) => {
  const index = new Map<string, number>();
  const rows: K[] = [];
  return {
    rows,
    of: (k: K): number => {
      const id = key(k);
      const found = index.get(id);
      if (found !== undefined) return found;
      index.set(id, rows.length);
      rows.push(k);
      return rows.length - 1;
    },
  };
};

export const encodeSnapshot = (loaded: Snapshot): Uint8Array => {
  const operators = indexer<Operator>((o) => JSON.stringify(operatorRow(o)));
  const stations = indexer<{ code: string; name: string }>((s) => JSON.stringify([s.code, s.name]));
  const trainRow = (t: Train, within: Timetable): TrainRow => [
    t.number,
    t.category,
    operators.of(t.operator),
    t.validFrom === within.validFrom ? null : t.validFrom,
    t.validTo === within.validTo ? null : t.validTo,
    t.calendar === undefined ? null : t.calendar.map((r): CalendarRow => [r.from, r.to, r.weekdays]),
    t.stops.map((s): StopRow => [stations.of(s), s.arrival ?? null, s.departure ?? null, s.metres]),
  ];
  const timetables = loaded.timetables.map(
    (t): TimetableRow => [operators.of(t.operator), t.validFrom, t.validTo, t.exportedOn ?? null, t.resourceName, t.resourceUrl, t.trains.map((train) => trainRow(train, t))],
  );
  const skipped = loaded.skipped.map((s) => [operators.of(s.operator), s.reason] as const);
  const failures = loaded.failures.map((f) => [operators.of(f.operator), f.resource, f.message] as const);
  const document: Document = {
    format: SNAPSHOT_FORMAT,
    checkedAt: loaded.checkedAt,
    operators: operators.rows.map(operatorRow),
    stations: stations.rows.map((s) => [s.code, s.name] as const),
    timetables,
    skipped,
    failures,
  };
  return new TextEncoder().encode(JSON.stringify(document));
};

const unreadable = (what: string): never => fail(drift(`the timetable snapshot is not readable: ${what}`));

/** Reads the format id out of the front of the bytes without parsing the rest. */
const formatOf = (bytes: Uint8Array): string | undefined => {
  const head = new TextDecoder().decode(bytes.subarray(0, 96));
  return /^\{"format":"((?:[^"\\]|\\.)*)"/.exec(head)?.[1];
};

export const decodeSnapshot = (bytes: Uint8Array): Snapshot => {
  const format = formatOf(bytes);
  if (format !== SNAPSHOT_FORMAT) return fail(drift(`the timetable snapshot is format ${format === undefined ? "unknown" : `"${format}"`}, this server reads "${SNAPSHOT_FORMAT}"`));
  let document: Document;
  try {
    document = JSON.parse(new TextDecoder().decode(bytes)) as Document;
  } catch (thrown) {
    return unreadable(thrown instanceof Error ? thrown.message : String(thrown));
  }
  if (document.format !== SNAPSHOT_FORMAT || !Array.isArray(document.operators) || !Array.isArray(document.stations) || !Array.isArray(document.timetables)) return unreadable("a table is missing");
  const operators = document.operators.map(
    ([id, name, licence, licenceUrl, datasetUrl]): Operator => ({ id, name, licence, licenceUrl: licenceUrl ?? undefined, datasetUrl }),
  );
  const operatorAt = (i: number): Operator => operators[i] ?? unreadable(`operator ${i} is not in the table`);
  /** One object per (code, name) pair; every stop at it shares the pair's strings. */
  const stations = document.stations.map(([code, name]) => ({ code, name }));
  const timetables = document.timetables.map(([operatorIndex, validFrom, validTo, exportedOn, resourceName, resourceUrl, rows]): Timetable => {
    const operator = operatorAt(operatorIndex);
    const trains = rows.map((row: TrainRow): Train => {
      const [number, category, trainOperator, from, to, calendar, stops] = row;
      return {
        number,
        category,
        operator: trainOperator === operatorIndex ? operator : operatorAt(trainOperator),
        stops: stops.map(([station, arrival, departure, metres]: StopRow): Stop => {
          const s = stations[station] ?? unreadable(`station ${station} is not in the table`);
          return { code: s.code, name: s.name, arrival: arrival ?? undefined, departure: departure ?? undefined, metres };
        }),
        calendar: calendar === null ? undefined : calendar.map(([f, t, weekdays]: CalendarRow): CalendarRange => ({ from: f, to: t, weekdays })),
        validFrom: from ?? validFrom,
        validTo: to ?? validTo,
      };
    });
    return { operator, validFrom, validTo, exportedOn: exportedOn ?? undefined, resourceName, resourceUrl, trains };
  });
  if (!Array.isArray(document.skipped) || !Array.isArray(document.failures)) unreadable("the skipped or failed files are missing");
  return {
    timetables,
    skipped: document.skipped.map(([operator, reason]): Skipped => ({ operator: operatorAt(operator), reason })),
    failures: document.failures.map(([operator, resource, message]): Failure => ({ operator: operatorAt(operator), resource, message })),
    checkedAt: document.checkedAt,
  };
};

/** The indexed load a snapshot stands for: what the use cases answer from. */
export const freshOf = (snapshot: Snapshot): Fresh => ({ ...snapshot, network: networkOf(snapshot.timetables) });

/** The current snapshot a follower holds, and a note when it could not move to a newer one. */
export type Followed = { readonly value: Fresh; readonly stale?: string | undefined };

/**
 * The timetable port for a Worker: it holds nothing and fetches nothing, it
 * answers with whatever the follower says is current, so a replaced snapshot
 * reaches the next call and a failed replacement is reported as stale.
 */
export const makeSnapshotTimetables = (current: () => Promise<Followed>): TimetablePort => {
  let last: Loaded | undefined;
  return {
    loaded: async () => {
      const { value, stale } = await current();
      last = stale === undefined ? value : { ...value, stale };
      return last;
    },
    peek: () => last,
  };
};
