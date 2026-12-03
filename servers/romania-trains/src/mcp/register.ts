import { isIsoDate, type McpServer } from "@foreverworks/mcp-kit";
import { z } from "zod";

import type { Deps } from "../app/ports.js";
import { liveTrains } from "../app/usecases/live.js";
import { findStation, health, journeys, operators, stationBoard, train } from "../app/usecases/timetable.js";
import { handled } from "./envelope.js";

const day = z.string().trim().refine(isIsoDate, { message: "a calendar date, YYYY-MM-DD" });
const clock = z.string().trim().regex(/^\d{1,2}:\d{2}$/, "a time, HH:MM");
const station = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe(
    'A station\'s name, with or without diacritics ("Brasov", "Cluj Napoca"), or its code from find_station. A name that starts several stations\' names, such as "Timisoara", stands for all of them when they are a handful.',
  );
const trainNumber = z.string().trim().regex(/^[0-9A-Za-z-]{1,10}$/, "a train number like 1741").describe("The train's number as on the ticket, without its category: 1741, not IR 1741.");

/** The whole tool surface. */
export const registerAll = (server: McpServer, deps: Deps): void => {
  server.registerTool(
    "health",
    {
      title: "Health",
      description:
        "Whether the timetables can be read now: how many operators, trains and stations are loaded, the days they cover, and when data.gov.ro was last read. The first call after a start downloads every timetable (about 20 MB) and takes a few seconds.",
      inputSchema: {},
    },
    handled(() => health(deps)),
  );

  server.registerTool(
    "operators",
    {
      title: "Train operators",
      description:
        "Every passenger train operator Infofer publishes a timetable for, with its trains, the timetable years loaded, each dataset's licence and address, and the operators whose datasets hold no current timetable. Use it to answer which companies run trains in Romania, or to filter a station board by operator.",
      inputSchema: {},
    },
    handled(() => operators(deps)),
  );

  server.registerTool(
    "find_station",
    {
      title: "Find a station",
      description:
        "Stations whose name matches part of a name, diacritics ignored, closest match first and then the busiest: each with its code and how many trains stop there. Use it when a station name is vague (\"Bucuresti\" matches a dozen stations) before station_board or journeys.",
      inputSchema: {
        query: z.string().trim().min(1).max(100).describe('Part of a station\'s name: "brasov", "Bucuresti Nord", "Sinaia".'),
        limit: z.number().int().min(1).max(50).default(10).describe("How many stations to return."),
      },
    },
    handled((a) => findStation(deps, { query: a.query, limit: a.limit })),
  );

  server.registerTool(
    "station_board",
    {
      title: "Departures or arrivals at a station",
      description:
        "A station's departures or arrivals on a day, every operator, in time order: each train's number, category, operator, where it comes from and goes to, and the time. Includes trains that left their first station the day before. Today starts from now unless from_time is given. Times are Bucharest's, as YYYY-MM-DDTHH:MM. Timetable only: no platforms or delays (live_trains has delays).",
      inputSchema: {
        station,
        date: day.optional().describe("The day, YYYY-MM-DD; default today."),
        kind: z.enum(["departures", "arrivals"]).default("departures").describe("departures (the default) or arrivals."),
        from_time: clock.optional().describe("Start at this time, HH:MM; default now for today, else 00:00."),
        operator: z.string().trim().max(100).optional().describe("Only this operator: its id from operators, or part of its name (\"regio\", \"astra\")."),
        limit: z.number().int().min(1).max(200).default(30).describe("How many trains to return."),
      },
    },
    handled((a) => stationBoard(deps, { station: a.station, date: a.date, kind: a.kind, from_time: a.from_time, limit: a.limit, operator: a.operator })),
  );

  server.registerTool(
    "journeys",
    {
      title: "Journeys between two stations",
      description:
        "Train journeys from one station to another leaving on a day, across every operator: direct trains and journeys with changes, each with its legs (train, operator, where to change, times) and duration, sorted by departure. A journey beaten on departure, arrival and changes by another is left out. Today starts from now unless after is given. Times are Bucharest's, as YYYY-MM-DDTHH:MM. Timetable only: check live_trains for delays on the day.",
      inputSchema: {
        from: station,
        to: station,
        date: day.optional().describe("The day of departure, YYYY-MM-DD; default today."),
        after: clock.optional().describe("Leave at or after this time, HH:MM; default now for today, else 00:00."),
        max_changes: z.number().int().min(0).max(3).default(2).describe("At most this many changes of train; 0 for direct trains only."),
        min_transfer_minutes: z.number().int().min(0).max(120).default(5).describe("Minutes needed to change trains."),
        limit: z.number().int().min(1).max(20).default(8).describe("How many journeys to return."),
      },
    },
    handled((a) =>
      journeys(deps, { from: a.from, to: a.to, date: a.date, after: a.after, max_changes: a.max_changes, min_transfer_minutes: a.min_transfer_minutes, limit: a.limit }),
    ),
  );

  server.registerTool(
    "train",
    {
      title: "A train's route and calendar",
      description:
        "One train by number: its operator, category, every stop with arrival and departure times and distance, whether it runs on the date, its next days of running, and its full calendar (date ranges with weekdays; public holidays show as gaps). Around mid December, when one timetable year ends and the next begins, the version in force on the date is given.",
      inputSchema: {
        number: trainNumber,
        date: day.optional().describe("The day, YYYY-MM-DD; default today."),
      },
    },
    handled((a) => train(deps, { number: a.number, date: a.date })),
  );

  server.registerTool(
    "live_trains",
    {
      title: "Live delays of trains running now",
      description:
        "Trains running now on Infofer's public live map, every operator: delay in minutes (negative is early), a position (latitude, longitude, bearing) with whether it is the train's own GPS fix, a staff report or an estimate, and the time of that report, joined to the timetable for operator and route. With numbers, just those trains; otherwise the most delayed first. Unofficial: no platforms and no cancellations, and a train missing from the map has no live data, which does not mean it is cancelled. The map is read at most once a minute.",
      inputSchema: {
        numbers: z.array(trainNumber).min(1).max(30).optional().describe('Train numbers to look up, e.g. ["1741", "16021"]; default every train running.'),
        min_delay_minutes: z.number().int().min(-60).max(1440).optional().describe("Only trains at least this many minutes late. Not with numbers."),
        limit: z.number().int().min(1).max(500).default(50).describe("How many trains to return when listing."),
      },
    },
    handled((a) => liveTrains(deps, { numbers: a.numbers, min_delay_minutes: a.min_delay_minutes, limit: a.limit })),
  );
};
