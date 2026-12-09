---
"@foreverworks/mcp-bucharest-transit": minor
---

`departures` and `route` now show live predicted times. For the next two hours the server reads the transport authority's GTFS-Realtime trip updates (at most once a minute, from the same host as the service alerts) and lays them over the timetable: `departures` gives each time as `predicted` or `scheduled`, with the scheduled time and the delay beside a prediction, leaves out a vehicle that has already gone, keeps one running late, gives a cancelled trip or a skipped stop its own `time_is` (`cancelled`, `skipped`) and names the lines the live feed does not cover. The first ride of each `route` journey carries `predicted_departs` and `predicted_arrives` when there is a prediction, and says when there is none. When the live feed does not answer, or its timestamp is more than five minutes old, the answer is the timetable's and says why. `BUCHAREST_TRANSIT_TRIP_UPDATES_URL` points it at another feed.

Metro stations the timetable leaves untimed are now placed by the distance travelled along the line, not spread evenly by stop count, which moves some of them by up to a minute. Every tool still only reads.
