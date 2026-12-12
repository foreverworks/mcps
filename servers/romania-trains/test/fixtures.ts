/**
 * The invented fixtures shared by the server tests: a fake data.gov.ro with
 * Infofer-shaped XML, and a fake live map. Every station, train and operator
 * here is made up.
 */
type Section = { from: [string, string]; to: [string, string]; dep: number; arr: number; stop: "C" | "N" | "A" | "T"; km?: number };

export const h = (hh: number, mm = 0): number => hh * 3600 + mm * 60;

/** Infofer's ElementTrasa list for a route; times may pass midnight, written wrapped as Infofer writes them. */
const trasa = (sections: readonly Section[]): string =>
  sections
    .map(
      (s, i) =>
        `<ElementTrasa Ajustari="0" CodStaDest="${s.to[0]}" CodStaOrigine="${s.from[0]}" DenStaDestinatie="${s.to[1]}" DenStaOrigine="${s.from[1]}" ` +
        `Km="${s.km ?? 10000}" OraP="${s.dep % 86400}" OraS="${s.arr % 86400}" Secventa="${i + 1}" StationareSecunde="60" TipOprire="${s.stop}"/>`,
    )
    .join("");

const tren = (number: string, category: string, sections: readonly Section[], calendar: string): string =>
  `<Tren CategorieTren="${category}" Numar="${number}" Operator="1000001"><Trase><Trasa Id="1" Tip="Implicita">${trasa(sections)}<ModificariInParcurs/></Trasa></Trase><Grupe/><RestrictiiTren>${calendar}</RestrictiiTren></Tren>`;

const xml = (from: string, to: string, trains: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?><XmlIf encoding="UTF-8" version="1.0"><XmlMts><Mt DataExport="20261201" MtValabilDeLa="${from}" MtValabilPinaLa="${to}" Versiune="1"><Trenuri>${trains}</Trenuri></Mt></XmlMts></XmlIf>`;

const ALFA: [string, string] = ["100", "Alfa Nord"];
const HALT: [string, string] = ["150", "Halta Mică"];
const BRAVO: [string, string] = ["200", "Bravo"];
const STEF: [string, string] = ["300", "Ştefăneşti Vale"]; // cedilla letters, as Infofer often writes them
const DELTA: [string, string] = ["400", "Delta Est"];
const DELTA2: [string, string] = ["401", "Delta Vest"];

/** Monday to Friday (bits 0-4) plus the high bits Infofer sets that are not weekdays; a holiday gap on 2026-12-25. */
const WEEKDAYS_WITH_GAP =
  '<CalendarTren DeLa="20261213" Id="1" PinaLa="20261224" Tip="Da" Zile="16671"/><CalendarTren DeLa="20261226" Id="2" PinaLa="20271211" Tip="Da" Zile="16671"/>';
const EVERY_DAY = '<CalendarTren DeLa="20261213" Id="1" PinaLa="20271211" Tip="Da" Zile="16767"/>';

const OP_ONE_2027 = xml(
  "20261213",
  "20271211",
  // 100: Alfa Nord 08:00, passes Halta Mică, stops at Bravo 09:00-09:01, Ștefănești Vale 10:00.
  tren(
    "100",
    "R",
    [
      { from: ALFA, to: HALT, dep: h(8), arr: h(8, 30), stop: "C" },
      { from: HALT, to: BRAVO, dep: h(8, 30), arr: h(9), stop: "N" },
      { from: BRAVO, to: STEF, dep: h(9, 1), arr: h(10), stop: "C" },
    ],
    WEEKDAYS_WITH_GAP,
  ) +
    // 200: a night train, Bravo 23:30 to Ștefănești Vale 00:45 the next day.
    tren("200", "IR", [{ from: BRAVO, to: STEF, dep: h(23, 30), arr: h(24, 45), stop: "C" }], EVERY_DAY),
);
const OP_TWO_2027 = xml(
  "20261213",
  "20271211",
  // 300: no calendar at all, so every day; Ștefănești Vale 10:20 to Delta Est 11:00.
  tren("300", "R-E", [{ from: STEF, to: DELTA, dep: h(10, 20), arr: h(11), stop: "C" }], "") +
    tren("301", "R", [{ from: STEF, to: DELTA2, dep: h(12), arr: h(12, 30), stop: "C" }], ""),
);
/** Last year's timetable, over before the day the tests run: read, then dropped. */
const OP_TWO_2026 = xml("20251214", "20261212", tren("999", "R", [{ from: ALFA, to: DELTA, dep: h(6), arr: h(7), stop: "C" }], ""));

const dataset = (name: string, title: string, resources: readonly { name: string; file: string; modified: string }[], licence = "OGL-ROU-1.0") => ({
  name,
  title,
  license_title: licence,
  license_url: "https://data.gov.ro/pages/licence",
  resources: resources.map((r) => ({ name: r.name, url: `https://data.gov.ro/files/${r.file}`, last_modified: r.modified })),
});

export const CATALOGUE = {
  success: true,
  result: {
    results: [
      dataset("op-one", "Mers tren - Operator Unu", [
        { name: "Mers tren - Operator Unu 2026-2027", file: "one-2027.xml", modified: "2026-12-01T10:00:00" },
        { name: "Mers tren - Operator Unu 2019-2020", file: "one-2020.xml", modified: "2019-12-01T10:00:00" },
      ]),
      dataset("op-two", "Mers tren - Operator Doi", [
        { name: "Mers tren - Operator Doi 2026-2027", file: "two-2027.xml", modified: "2026-12-01T10:00:00" },
        { name: "Mers tren - Operator Doi 2025-2026", file: "two-2026.xml", modified: "2025-12-01T10:00:00" },
      ], "Creative Commons Attribution 4.0"),
      dataset("op-gone", "Mers tren - Operator Vechi", [{ name: "Mers tren - Operator Vechi 2016-2017", file: "gone.xml", modified: "2016-12-01T10:00:00" }]),
    ],
  },
};

export const MAP = `
  var icon=L.svgIcon({ iconHtml: \`<tspan>IR</tspan>\`, borderColor: '#004ba0', bearing: 90.5, });
  var theoreticalGpsPositionLatitude = 45.5; var theoreticalGpsPositionLongitude = 25.5;
  marker = L.marker([theoreticalGpsPositionLatitude, theoreticalGpsPositionLongitude],{icon:icon}).bindPopup(\`
    <span class="span-train-category-ir">IR </span>
    <a href="/ro-RO/Trains?TrainRunningNumber=0200&amp;Date=14.12.2026">0200</a>
    <span class=color-firebrick><b>12 min</b> &#xEE;nt&#xE2;rziere</span>
    <div class="my-1 p-1 alert alert-success">Pozi&#x21B;ie ESTIMAT&#x102; pe baza raport&#x103;rii CFR de la 23:40</div>\`);
  searchMarkers["0200"] = marker;
  var icon=L.svgIcon({ iconHtml: \`<tspan>R</tspan>\`, bearing: 10, });
  var theoreticalGpsPositionLatitude = 46.1; var theoreticalGpsPositionLongitude = 24.2;
  marker = L.marker([1,1]).bindPopup(\`<span class="span-train-category-r">R </span>
    <a href="/ro-RO/Trains?TrainRunningNumber=300&amp;Date=14.12.2026">300</a>
    <span class=color-darkgreen>f&#x103;r&#x103; &#xEE;nt&#xE2;rziere</span>
    <div class="alert alert-warning">RAPORTAT de personalul CFR la 23:41</div>\`);
  searchMarkers["300"] = marker;
  var icon=L.svgIcon({ iconHtml: \`<tspan>R</tspan>\`, bearing: 67, });
  var lastGpsPositionLatitude = 44.36; var lastGpsPositionLongitude = 25.77;
  marker = L.marker([lastGpsPositionLatitude, lastGpsPositionLongitude]).bindPopup(\`<span class="span-train-category-r">
      R
    </span>
    <a href="/ro-RO/Trains?TrainRunningNumber=301&amp;Date=14.12.2026">301</a>
    <span class=color-firebrick><b>36 min</b> &#xEE;nt&#xE2;rziere</span>
    <div class="my-1 p-1 alert alert-success">Ultima pozi&#x21B;ie GPS la 0:05</div>\`);
  searchMarkers["301"] = marker;
  L.map('map');`;

export const FILES: Readonly<Record<string, string>> = {
  "/files/one-2027.xml": OP_ONE_2027,
  "/files/two-2027.xml": OP_TWO_2027,
  "/files/two-2026.xml": OP_TWO_2026,
};

/** 2026-12-14 06:00 in Bucharest, a Monday. */
export const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);

export const fake = (asked: string[], overrides: Readonly<Record<string, Response>> = {}): typeof globalThis.fetch =>
  (async (input: Parameters<typeof globalThis.fetch>[0]) => {
    const url = new URL(String(input));
    asked.push(url.pathname);
    const override = overrides[url.pathname];
    if (override !== undefined) return override.clone();
    if (url.origin === "https://data.gov.ro" && url.pathname === "/api/3/action/package_search") return Response.json(CATALOGUE);
    if (url.origin === "https://mersultrenurilor.infofer.ro" && url.pathname === "/ro-RO/Trains/LoadMapPartial") return new Response(MAP, { headers: { "content-type": "text/html" } });
    const file = url.origin === "https://data.gov.ro" ? FILES[url.pathname] : undefined;
    if (file === undefined) return new Response("<html><body>Not Found</body></html>", { status: 404, headers: { "content-type": "text/html" } });
    return new Response(file, { headers: { "content-type": "application/xml" } });
  }) as typeof globalThis.fetch;

