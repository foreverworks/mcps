/**
 * A GTFS feed, read and indexed: the shape every other module works on.
 * Stops, routes and trips are arrays addressed by index; a trip's stop times
 * are a slice of three parallel typed arrays, because the Bucharest feed
 * holds about 1.5 million of them and objects would cost ten times the
 * memory. Times are seconds after the service day's midnight and pass 24:00
 * for trips that run past midnight, as GTFS writes them. Pure data.
 */

export type RouteMode = "metro" | "tram" | "trolleybus" | "bus" | "rail" | "other";
/** Which fare network a route belongs to: the metro and the surface lines are priced apart. */
export type FareNetwork = "metro" | "surface";

export type Agency = { readonly id: string; readonly name: string; readonly url: string; readonly phone: string; readonly fareUrl: string };

export type Route = {
  readonly id: string;
  readonly agency: string;
  readonly shortName: string;
  readonly longName: string;
  readonly mode: RouteMode;
  readonly network: FareNetwork;
  readonly color: string;
};

export type StopKind = "stop" | "station" | "entrance" | "node" | "boarding_area";

export type Stop = {
  readonly id: string;
  readonly name: string;
  readonly desc: string;
  readonly lat: number;
  readonly lon: number;
  readonly kind: StopKind;
  /** Index of the parent station, or -1. */
  readonly parent: number;
  readonly platformCode: string;
  readonly level: string;
};

export type Service = {
  readonly id: string;
  /** Monday first. */
  readonly weekdays: readonly boolean[];
  /** YYYY-MM-DD, inclusive; empty for a service defined by calendar_dates alone. */
  readonly start: string;
  readonly end: string;
  readonly added: ReadonlySet<string>;
  readonly removed: ReadonlySet<string>;
};

export type Trip = {
  readonly id: string;
  readonly route: number;
  readonly service: number;
  readonly headsign: string;
  readonly direction: number;
  /** First index of its stop times in StopTimes. */
  readonly first: number;
  readonly count: number;
};

/** `sequence` is the feed's stop_sequence: increasing within a trip, not always contiguous; live updates name stops by it. */
export type StopTimes = { readonly stop: Int32Array; readonly arrival: Int32Array; readonly departure: Int32Array; readonly sequence: Int32Array };

/** GTFS pathway_mode: 1 walkway, 2 stairs, 3 moving walkway, 4 escalator, 5 elevator, 6 fare gate, 7 exit gate. */
export type Pathway = { readonly from: number; readonly to: number; readonly mode: number; readonly bidirectional: boolean; readonly seconds: number | undefined };

/** GTFS transfer_type: 0 or empty recommended, 1 timed, 2 needs min_transfer_time, 3 not possible. */
export type Transfer = { readonly from: number; readonly to: number; readonly type: number; readonly minSeconds: number | undefined };

export type FareProduct = { readonly id: string; readonly name: string; readonly amount: string; readonly currency: string; readonly media: string };
export type FareMedia = { readonly id: string; readonly name: string; readonly type: number };
export type FareLegRule = { readonly group: string; readonly network: string; readonly product: string };
export type FareTransferRule = {
  readonly from: string;
  readonly to: string;
  /** -1 is unlimited; undefined is a single transfer. */
  readonly transferCount: number | undefined;
  readonly durationLimit: number | undefined;
  /** 0 departure to arrival, 1 departure to departure, 2 arrival to departure, 3 arrival to arrival. */
  readonly durationLimitType: number | undefined;
  readonly fareTransferType: number;
};

export type Fares = {
  readonly products: readonly FareProduct[];
  readonly media: readonly FareMedia[];
  readonly legRules: readonly FareLegRule[];
  readonly transferRules: readonly FareTransferRule[];
  /** route_networks.txt: route id to network id. */
  readonly routeNetworks: ReadonlyMap<string, string>;
};

export type FeedInfo = { readonly publisher: string; readonly publisherUrl: string; readonly version: string; readonly start: string; readonly end: string };

export type Attribution = { readonly organization: string; readonly role: readonly string[]; readonly url: string };

export type Feed = {
  readonly info: FeedInfo;
  readonly agencies: readonly Agency[];
  readonly routes: readonly Route[];
  readonly stops: readonly Stop[];
  readonly services: readonly Service[];
  readonly trips: readonly Trip[];
  readonly stopTimes: StopTimes;
  readonly pathways: readonly Pathway[];
  readonly transfers: readonly Transfer[];
  readonly levels: ReadonlyMap<string, { readonly index: number; readonly name: string }>;
  readonly amenities: readonly { readonly stop: number; readonly type: string; readonly available: boolean }[];
  readonly fares: Fares;
  readonly attributions: readonly Attribution[];
};

/** GTFS route_type to a mode a person names. */
export const modeOf = (routeType: number): RouteMode => {
  if (routeType === 1) return "metro";
  if (routeType === 0 || (routeType >= 900 && routeType < 1000)) return "tram";
  if (routeType === 11 || routeType === 800) return "trolleybus";
  if (routeType === 3 || (routeType >= 700 && routeType < 800)) return "bus";
  if (routeType === 2 || (routeType >= 100 && routeType < 200)) return "rail";
  return "other";
};
