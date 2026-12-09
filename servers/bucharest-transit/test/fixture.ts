/**
 * An invented city in GTFS, shaped like the Bucharest feed (parent stations
 * with T and R platforms, a station with two halls, entrances with pathways,
 * route networks and Fares v2) but with made-up names, places and prices.
 *
 *   M9  Alfa - Centru 1 (M9) - Est        every 10 min on weekdays, 15 at weekends
 *   M8  Nord - Centru 2 (M8) - Sud        every 10 min on weekdays
 *   300 Livada - Piața Mare (beside Centru) every 20 min on weekdays
 *   301 Livada (another one, far away) - Capăt
 *
 * The last M9 train towards Est leaves Alfa at 23:58 and reaches Est at
 * 24:06, past midnight, as GTFS writes it.
 */
import { crc32 } from "node:zlib";

const hm = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`;

type StopTime = [trip: string, minutes: number, stop: string];

const every = (from: number, to: number, step: number): number[] => {
  const out: number[] = [];
  for (let t = from; t <= to; t += step) out.push(t);
  return out;
};

const build = (): Record<string, string> => {
  const trips: string[] = [];
  const times: StopTime[] = [];
  const add = (route: string, service: string, direction: number, headsign: string, start: number, legs: readonly [string, number][]): void => {
    const id = `${route}_${service}_${direction}_${start}`;
    trips.push(`${route},${service},${id},${headsign},${direction}`);
    for (const [stop, offset] of legs) times.push([id, start + offset, stop]);
  };
  const m9East: [string, number][] = [["A_T", 0], ["C1_T", 4], ["E_T", 8]];
  const m9West: [string, number][] = [["E_R", 0], ["C1_R", 4], ["A_R", 8]];
  for (const t of [...every(5 * 60, 23 * 60 + 50, 10), 23 * 60 + 58]) add("M9", "LV", 0, "Est", t, m9East);
  for (const t of every(5 * 60 + 5, 23 * 60 + 55, 10)) add("M9", "LV", 1, "Alfa", t, m9West);
  for (const t of every(6 * 60, 23 * 60, 15)) add("M9", "SD", 0, "Est", t, m9East);
  for (const t of every(6 * 60 + 5, 23 * 60 + 5, 15)) add("M9", "SD", 1, "Alfa", t, m9West);
  for (const t of every(5 * 60 + 3, 23 * 60 + 3, 10)) add("M8", "LV", 0, "Sud", t, [["N_T", 0], ["C2_T", 3], ["S_T", 6]]);
  for (const t of every(5 * 60 + 7, 23 * 60 + 7, 10)) add("M8", "LV", 1, "Nord", t, [["S_R", 0], ["C2_R", 3], ["N_R", 6]]);
  for (const t of every(6 * 60, 22 * 60, 20)) add("300", "LV", 0, "Piața Mare", t, [["L1", 0], ["P1", 12]]);
  for (const t of every(6 * 60 + 10, 22 * 60 + 10, 20)) add("300", "LV", 1, "Livada", t, [["P2", 0], ["L1", 12]]);
  for (const t of every(6 * 60, 21 * 60, 60)) add("301", "LV", 0, "Capăt", t, [["L2", 0], ["K", 9]]);

  const sequence = new Map<string, number>();
  const stopTimes = times.map(([trip, minutes, stop]) => {
    const n = sequence.get(trip) ?? 0;
    sequence.set(trip, n + 1);
    return `${trip},${hm(minutes)},${hm(minutes)},${stop},${n}`;
  });

  return {
    "agency.txt": "agency_id,agency_name,agency_url,agency_timezone\nMET,Metro Exemplu SA,https://metro.example.com,Europe/Bucharest\nSUR,Transport Exemplu SA,https://bus.example.com,Europe/Bucharest\n",
    "feed_info.txt": "feed_publisher_name,feed_publisher_url,feed_lang,feed_version\nExample Transit Data,https://data.example.com,ro,9.9.9-test\n",
    "attributions.txt": "organization_name,is_authority,is_producer,is_operator,attribution_url\nExample Authority,1,0,0,https://authority.example.com\nExample Transit Data,0,1,0,https://data.example.com\n",
    "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nLV,1,1,1,1,1,0,0,20261101,20270131\nSD,0,0,0,0,0,1,1,20261101,20270131\n",
    "routes.txt": 'route_id,agency_id,route_short_name,route_long_name,route_type,route_color\nM9,MET,M9,"Alfa - Est",1,F8C301\nM8,MET,M8,Nord - Sud,1,495676\n300,SUR,300,Livada - Piața Mare,3,1D71B8\n301,SUR,301,Livada - Capăt,0,BE1622\n',
    "route_networks.txt": "route_id,network_id\nM9,metro_network\nM8,metro_network\n300,surface_network\n301,surface_network\n",
    "stops.txt": [
      "stop_id,stop_name,stop_desc,stop_lat,stop_lon,location_type,platform_code,parent_station,level_id",
      "ST_A,Alfa,,45.000,25.000,1,,,",
      "A_T,Alfa,,45.000,25.000,,1,ST_A,0",
      "A_R,Alfa,,45.000,25.000,,2,ST_A,0",
      "ST_C,Centru,,45.010,25.000,1,,,",
      "C1_T,Centru 1 (M9),,45.010,25.000,,1,ST_C,0",
      "C1_R,Centru 1 (M9),,45.010,25.000,,2,ST_C,0",
      "C2_T,Centru 2 (M8),,45.0105,25.0005,,1,ST_C,0",
      "C2_R,Centru 2 (M8),,45.0105,25.0005,,2,ST_C,0",
      'ENT_A,Scări Centru 1 (M9) A,"Bd. Exemplu",45.0101,25.0001,2,,ST_C,1',
      "ENT_B,Lift Centru 2 (M8) B,Str. Model,45.0106,25.0006,2,,ST_C,1",
      "ST_E,Est,,45.020,25.000,1,,,",
      "E_T,Est,,45.020,25.000,,1,ST_E,0",
      "E_R,Est,,45.020,25.000,,2,ST_E,0",
      "ST_N,Nord,,45.010,24.980,1,,,",
      "N_T,Nord,,45.010,24.980,,1,ST_N,0",
      "N_R,Nord,,45.010,24.980,,2,ST_N,0",
      "ST_S,Sud,,45.010,25.020,1,,,",
      "S_T,Sud,,45.010,25.020,,1,ST_S,0",
      "S_R,Sud,,45.010,25.020,,2,ST_S,0",
      "P1,Piața Mare,Bd. Exemplu,45.0102,25.0003,,,,",
      "P2,Piața Mare,Str. Model,45.0103,25.0006,,,,",
      "L1,Livada,Str. Livezii,45.040,25.000,,,,",
      "L2,Livada,Șos. Departe,45.200,25.200,,,,",
      "K,Capăt,Șos. Departe,45.210,25.200,,,,",
    ].join("\n"),
    "trips.txt": `route_id,service_id,trip_id,trip_headsign,direction_id\n${trips.join("\n")}\n`,
    "stop_times.txt": `trip_id,arrival_time,departure_time,stop_id,stop_sequence\n${stopTimes.join("\n")}\n`,
    "levels.txt": "level_id,level_index,level_name\n0,-1,Underground\n1,0,Street\n",
    "pathways.txt": "pathway_id,from_stop_id,to_stop_id,pathway_mode,is_bidirectional\nPW1,C1_T,ENT_A,2,1\nPW2,C1_T,ENT_A,4,0\nPW3,C2_T,ENT_B,5,1\n",
    "transfers.txt": "from_stop_id,to_stop_id,transfer_type,min_transfer_time\nC1_R,C2_R,2,200\n",
    "stop_amenities.txt": "stop_id,amenity_type,amenity_status\nST_C,restrooms,1\n",
    "fare_media.txt": "fare_media_id,fare_media_name,fare_media_type\ncemv,Card bancar,3\ncard,Card Exemplu,2\n",
    "fare_products.txt": [
      "fare_product_id,fare_product_name,amount,currency,fare_media_id",
      "metro_single_cemv,Metro ride,4.00,RON,cemv",
      "metro_single_card,Metro ride,4.00,RON,card",
      "metro_day,Metro day pass,10.00,RON,card",
      "bus_single_cemv,Surface ride,2.50,RON,cemv",
      "integrated_single,Integrated ride,6.00,RON,card",
    ].join("\n"),
    "fare_leg_rules.txt": [
      "leg_group_id,network_id,fare_product_id",
      "metro_only_trip,metro_network,metro_single_cemv",
      "metro_only_trip,metro_network,metro_single_card",
      "metro_only_trip,metro_network,metro_day",
      "surface_only_trip,surface_network,bus_single_cemv",
      "integrated_trip_metro,metro_network,integrated_single",
      "integrated_trip_surface,surface_network,integrated_single",
    ].join("\n"),
    "fare_transfer_rules.txt": [
      "from_leg_group_id,to_leg_group_id,transfer_count,duration_limit,duration_limit_type,fare_transfer_type",
      "surface_only_trip,surface_only_trip,-1,5400,0,0",
      "metro_only_trip,metro_only_trip,-1,,,0",
      "integrated_trip_surface,integrated_trip_surface,-1,7200,0,0",
      "integrated_trip_metro,integrated_trip_metro,-1,,,0",
      "integrated_trip_surface,integrated_trip_metro,,7200,1,0",
      "integrated_trip_metro,integrated_trip_surface,,7200,0,0",
    ].join("\n"),
  };
};

/** A ZIP of stored (uncompressed) entries: what a GTFS reader must open, with nothing to inflate. */
export const zipOf = (files: Record<string, string>): Buffer => {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    const nameBytes = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    directory.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const dir = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
};

export const FIXTURE_FILES = build();
export const fixtureZip = (): Buffer => zipOf(FIXTURE_FILES);

/** Protocol buffer writing, for a GTFS-Realtime alert message. */
const varint = (n: number): Buffer => {
  const out: number[] = [];
  let v = n;
  while (v >= 128) {
    out.push((v % 128) | 128);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return Buffer.from(out);
};
const field = (number: number, value: Buffer | string | number): Buffer =>
  typeof value === "number"
    ? Buffer.concat([varint(number * 8), varint(value)])
    : Buffer.concat([varint(number * 8 + 2), varint(Buffer.byteLength(value)), Buffer.from(value)]);
const translated = (texts: Record<string, string>): Buffer => Buffer.concat(Object.entries(texts).map(([lang, text]) => field(1, Buffer.concat([field(1, text), field(2, lang)]))));

export type FixtureAlert = { id: string; route?: string; stop?: string; start: number; end?: number; ro: string; en: string; effect: number; cause: number };

export const alertsMessage = (alerts: readonly FixtureAlert[], timestamp: number): Buffer =>
  Buffer.concat([
    field(1, Buffer.concat([field(1, "2.0"), field(2, 0), field(3, timestamp)])),
    ...alerts.map((a) =>
      field(
        2,
        Buffer.concat([
          field(1, a.id),
          field(
            5,
            Buffer.concat([
              field(1, Buffer.concat([field(1, a.start), ...(a.end === undefined ? [] : [field(2, a.end)])])),
              ...(a.route === undefined ? [] : [field(5, field(2, a.route))]),
              ...(a.stop === undefined ? [] : [field(5, field(5, a.stop))]),
              field(6, a.cause),
              field(7, a.effect),
              field(10, translated({ ro: a.ro, en: a.en })),
            ]),
          ),
        ]),
      ),
    ),
  ]);

/** A protobuf int32 field: a negative value is written as ten bytes, its 64-bit two's complement. */
const int32Field = (number: number, value: number): Buffer => {
  if (value >= 0) return field(number, value);
  const out: number[] = [];
  let v = BigInt(value) + (1n << 64n);
  while (v >= 128n) {
    out.push(Number(v % 128n) | 128);
    v /= 128n;
  }
  out.push(Number(v));
  return Buffer.concat([varint(number * 8), Buffer.from(out)]);
};

export type FixtureEvent = { time?: number; delay?: number };
export type FixtureStopUpdate = { stop: string; sequence?: number; arrival?: FixtureEvent; departure?: FixtureEvent; relationship?: number };
export type FixtureTripUpdate = { trip: string; route?: string; startDate?: string; relationship?: number; delay?: number; stops: readonly FixtureStopUpdate[] };

const eventOf = (e: FixtureEvent): Buffer => Buffer.concat([...(e.delay === undefined ? [] : [int32Field(1, e.delay)]), ...(e.time === undefined ? [] : [field(2, e.time)])]);

/** A GTFS-Realtime FeedMessage of trip updates, laid out as the reference defines it. */
export const tripUpdatesMessage = (updates: readonly FixtureTripUpdate[], timestamp: number): Buffer =>
  Buffer.concat([
    field(1, Buffer.concat([field(1, "2.0"), field(2, 0), field(3, timestamp)])),
    ...updates.map((u, k) =>
      field(
        2,
        Buffer.concat([
          field(1, `tu-${k}`),
          field(
            3,
            Buffer.concat([
              field(
                1,
                Buffer.concat([
                  field(1, u.trip),
                  ...(u.startDate === undefined ? [] : [field(3, u.startDate)]),
                  ...(u.relationship === undefined ? [] : [field(4, u.relationship)]),
                  ...(u.route === undefined ? [] : [field(5, u.route)]),
                ]),
              ),
              ...u.stops.map((s) =>
                field(
                  2,
                  Buffer.concat([
                    ...(s.sequence === undefined ? [] : [field(1, s.sequence)]),
                    ...(s.arrival === undefined ? [] : [field(2, eventOf(s.arrival))]),
                    ...(s.departure === undefined ? [] : [field(3, eventOf(s.departure))]),
                    field(4, s.stop),
                    ...(s.relationship === undefined ? [] : [field(5, s.relationship)]),
                  ]),
                ),
              ),
              field(4, timestamp),
              ...(u.delay === undefined ? [] : [int32Field(5, u.delay)]),
            ]),
          ),
        ]),
      ),
    ),
  ]);
