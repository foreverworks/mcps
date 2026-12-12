/** What the server tells a client about itself, the same on Node and on Workers. */
export const INSTRUCTIONS =
  "Bucharest's public transport, metro (Metrorex) and surface lines (STB buses, trams and trolleybuses, plus the Ilfov operators), from the " +
  "transport authority's official GTFS timetable kept on disk. Start with route for a trip between two places: it plans with real departures, " +
  "transfers, walking and the fare. station tells exits, lines and first and last trains; departures the next ones from a stop; line a line's " +
  "stops and frequency; alerts the live disruptions. Names may be typed without diacritics. Times are Bucharest's. departures and the first " +
  "ride of a route show the live predicted time where the authority's feed has one and say which times are only the timetable's: check " +
  "alerts before promising a connection.";
