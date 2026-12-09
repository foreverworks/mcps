import { isIsoDate, type McpServer } from "@foreverworks/mcp-kit";
import { z } from "zod";

import type { Deps } from "../app/ports.js";
import { alerts } from "../app/usecases/alerts.js";
import { findStation, station } from "../app/usecases/places.js";
import { route } from "../app/usecases/route.js";
import { departures, health, line } from "../app/usecases/timetable.js";
import { handled } from "./envelope.js";

const day = z.string().trim().refine(isIsoDate, { message: "a calendar date, YYYY-MM-DD" });
const clock = z.string().trim().regex(/^\d{1,2}:\d{2}$/, "a time, HH:MM");
const place = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe(
    'A metro station or stop by name, with or without diacritics ("Piata Unirii", "Gara de Nord", "Universitate"), an id from find_station ("metro:15100"), or a point as "latitude,longitude" for an address you already know the position of.',
  );
const lineName = z.string().trim().min(1).max(20).describe('A line as written on the vehicle: "M2" for the metro, "336", "1", "N101".');

/** The whole tool surface. */
export const registerAll = (server: McpServer, deps: Deps): void => {
  server.registerTool(
    "health",
    {
      title: "Health",
      description:
        "Which timetable is in use and how long it lasts: the feed's version, the days it covers and how many are left, when it was downloaded and last compared with the published one, and the lines and trips per operator. The first call after a start reads or downloads the timetable (about 9 MB) and indexes it, which takes a few seconds; every call after that answers from memory.",
      inputSchema: {},
    },
    handled(() => health(deps)),
  );

  server.registerTool(
    "find_station",
    {
      title: "Find a station or stop",
      description:
        "Metro stations and bus, tram and trolleybus stops whose name matches what you typed, diacritics optional and small misspellings forgiven, best match first: each with its id, the lines that call there and, for stops sharing a name, the street. Give \"latitude,longitude\" instead to list what is within a kilometre, nearest first. Use it when a name is vague, then pass the id to route, station or departures.",
      inputSchema: {
        query: z.string().trim().min(1).max(100).describe('Part of a name ("unirii", "Piata Victoriei 2", "Pipera"), or "44.4268,26.1025".'),
        kind: z.enum(["metro", "surface"]).optional().describe("Only metro stations, or only surface stops."),
        limit: z.number().int().min(1).max(50).default(10).describe("How many places to return."),
      },
    },
    handled((a) => findStation(deps, { query: a.query, limit: a.limit, kind: a.kind })),
  );

  server.registerTool(
    "route",
    {
      title: "Plan a journey across Bucharest",
      description:
        "How to get from one place to another by metro, bus, tram and trolleybus, from the real timetable: the next few journeys, each with its legs (line, direction, where to board and get off, departure and arrival, stops on the way), where to change and how long the walk is, the total time, the station exits at the end, and the fare with the ticket to buy. Leave at a time or arrive by one; ask for the metro alone if you like. After the last train it gives the first journeys of the next morning. Journeys are planned on the timetable; within the next two hours the first ride of each also carries its live predicted departure and arrival when the transport authority's feed has one, and says when it has none or the trip is cancelled. Call alerts for disruptions.",
      inputSchema: {
        from: place,
        to: place,
        date: day.optional().describe("The day of travel, YYYY-MM-DD; default today."),
        depart_at: clock.optional().describe("Leave at or after this time, HH:MM; default now for today, else 00:00."),
        arrive_by: clock.optional().describe("Arrive by this time instead, HH:MM. Not with depart_at."),
        modes: z.enum(["all", "metro"]).default("all").describe("all (the default) or metro to stay in the metro."),
        max_transfers: z.number().int().min(0).max(4).default(3).describe("At most this many changes of vehicle; 0 for direct only."),
        limit: z.number().int().min(1).max(6).default(3).describe("How many journeys to return."),
      },
    },
    handled((a) =>
      route(deps, { from: a.from, to: a.to, date: a.date, depart_at: a.depart_at, arrive_by: a.arrive_by, modes: a.modes, max_transfers: a.max_transfers, limit: a.limit }),
    ),
  );

  server.registerTool(
    "station",
    {
      title: "A station's lines, exits and first and last trains",
      description:
        "Everything about one metro station or stop: the lines and directions at each platform, the entrances and exits with their street and whether they have stairs, escalators or a lift, the levels, amenities such as toilets, and the first and last departure of every line and direction on a weekday, a Saturday and a Sunday. A station with two halls, such as Piața Unirii 1 and 2 or Piața Victoriei 1 and 2, is shown whole.",
      inputSchema: {
        station: place,
        date: day.optional().describe("Count weekdays and weekends from this day, YYYY-MM-DD; default today."),
      },
    },
    handled((a) => station(deps, { station: a.station, date: a.date })),
  );

  server.registerTool(
    "line",
    {
      title: "A line's stops and how often it runs",
      description:
        "One metro or surface line: its stops in order in each direction with the minutes from the first stop, the variants that start or end elsewhere, and how often it runs from its first stop in each part of the day (early, peaks, midday, evening, late), with the first and last departure on a weekday, a Saturday and a Sunday.",
      inputSchema: {
        line: lineName,
        date: day.optional().describe("Count weekdays and weekends from this day, YYYY-MM-DD; default today."),
      },
    },
    handled((a) => line(deps, { line: a.line, date: a.date })),
  );

  server.registerTool(
    "departures",
    {
      title: "Next departures from a stop",
      description:
        "The next departures from a metro station or stop, every line and direction, in time order: the time, how many minutes from the time asked, the line, where it is going and the platform. Within the next two hours each time is the live prediction where the transport authority's feed has one, with the scheduled time and the delay beside it, and every time says which kind it is; a vehicle already gone is left out, a late one still shows, a cancelled trip or a stop it will skip reads as such instead of as a time to catch, and lines the live feed does not cover keep their timetable times with a note saying so. Includes trips that started the day before and run past midnight; when nothing leaves within the window it says when the next departure is.",
      inputSchema: {
        station: place,
        line: lineName.optional().describe("Only this line."),
        date: day.optional().describe("The day, YYYY-MM-DD; default today."),
        time: clock.optional().describe("From this time, HH:MM; default now for today, else 00:00."),
        window_minutes: z.number().int().min(5).max(720).default(60).describe("How far ahead to look, in minutes."),
        limit: z.number().int().min(1).max(100).default(20).describe("How many departures to return."),
      },
    },
    handled((a) => departures(deps, { station: a.station, line: a.line, date: a.date, time: a.time, window_minutes: a.window_minutes, limit: a.limit })),
  );

  server.registerTool(
    "alerts",
    {
      title: "Disruptions on the network now",
      description:
        "The service alerts the transport authority publishes live: closed stations, diversions, works, reduced service. Each with its text in Romanian and English when given, the lines and stops it touches, its effect and cause, and when it applies. Filter by a line or a station; ask for upcoming ones too. Read live, at most once a minute.",
      inputSchema: {
        line: lineName.optional().describe("Only alerts that name this line."),
        station: place.optional().describe("Only alerts that name this station or stop."),
        include_upcoming: z.boolean().default(false).describe("Also alerts that have not started yet."),
        limit: z.number().int().min(1).max(100).default(20).describe("How many alerts to return."),
      },
    },
    handled((a) => alerts(deps, { line: a.line, station: a.station, include_upcoming: a.include_upcoming, limit: a.limit })),
  );
};
