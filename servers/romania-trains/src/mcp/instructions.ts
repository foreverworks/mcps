/** What the server tells a client at initialize, on Node (index.ts) and on Workers (worker.ts) alike. */
export const INSTRUCTIONS =
  "Romania's passenger train timetables for every operator Infofer publishes on data.gov.ro (CFR Călători, Regio Călători, Transferoviar, " +
  "Interregional, Astra Trans Carpatic, Softrans and others), plus live delays from Infofer's public map. Start with journeys for a trip " +
  "between two places, station_board for a station's trains, train for one train's stops. Station names may be typed without diacritics; " +
  "find_station resolves a vague one. Dates and times are Bucharest's. Timetables are static: no platforms or cancellations; live_trains " +
  "gives delay and estimated position of trains running now.";
