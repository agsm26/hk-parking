// Station-area pilot. Each coordinate approximates the MTR symbol on the
// Lands Department WGS84 basemap, never a specific gate or a walking route.
// Source checked 2026-12-18, z16, tile X/Y with pixel x,y from the top left:
// https://mapapi.geodata.gov.hk/gs/api/v1.0.0/xyz/basemap/wgs84/16/{X}/{Y}.png
// The Transport Department info feed names six associated car parks. An ID
// confirms only the listing, not an available space, exit or interchange rate.
import * as Core from "./core.js";
const { inHK, normText, pick } = Core;

export const STATIONS = [
  { id: "hong-kong", en: "Hong Kong Station", tc: "香港站", aliases: ["HK Station", "Hong Kong MTR", "香港地鐵站"],
    lat: 22.28467, lng: 114.15821, carParkId: "tdc8p3" }, // 53549/28604 222,223
  { id: "kowloon", en: "Kowloon Station", tc: "九龍站",
    lat: 22.30424, lng: 114.16145, carParkId: "tdc8p2" }, // 53550/28601 117,5
  { id: "tsing-yi", en: "Tsing Yi Station", tc: "青衣站",
    lat: 22.35839, lng: 114.10727, carParkId: "tdc8p1" }, // 53540/28590 152,93
  { id: "tsuen-wan-west", en: "Tsuen Wan West Station", tc: "荃灣西站",
    lat: 22.36839, lng: 114.10965, carParkId: "tdc8p14" }, // 53541/28588 7,101
  { id: "kam-sheung-road", en: "Kam Sheung Road Station", tc: "錦上路站",
    lat: 22.43513, lng: 114.06317, carParkId: "tdc8p15" }, // 53532/28575 145,65
  { id: "ocean-park", en: "Ocean Park Station", tc: "海洋公園站",
    lat: 22.24871, lng: 114.17432, carParkId: "tdc8p11" }, // 53552/28611 205,242
  // Historical complex-wide information only. See curated_carparks.json,
  // osm:way/185084369. Do not apply this offer to a particular garage.
  { id: "olympic", en: "Olympic Station", tc: "奧運站", aliases: ["奥运站", "Olympian City", "奧海城"],
    lat: 22.31780, lng: 114.16024, // 53550/28598 61,90
    offer: { source: "https://www.olympiancity.com.hk/en/Parking", checkedOn: "2026-09-10" } },
];

export function stationPlace(station, lang) {
  const { id, en, tc, lat, lng } = station;
  return { kind: "station", stationId: id, coordinate: { lat, lng },
    title: pick(lang, en, tc), subtitle: pick(lang, tc, en) };
}

export function stationMatches(query, lang) {
  const key = normText(query);
  return STATIONS.filter(({ en, tc, aliases = [] }) =>
    [en, tc, "MTR " + en, "港鐵" + tc, ...aliases].some(name => normText(name).startsWith(key)))
    .map(station => stationPlace(station, lang));
}

export const STATION_RADIUS_METRES = 1000;

// Keep the current Find order and all vehicle and availability restrictions.
// This comparison covers car parks only. Time-limited meters remain in Find.
export function stationParking(ranked, filter) {
  // An existing Home Screen installation can still have the pre-V3 core
  // during its first update. Defer recommendations until it can check them.
  if (!Core.isParkingOption) return [];
  return ranked.filter(row => row.cp.kind !== "onStreetMeter" &&
    Number.isFinite(row.dist) && row.dist >= 0 && row.dist <= STATION_RADIUS_METRES && Core.isParkingOption(row, filter)).slice(0, 3);
}

// Use the lot's map point rather than the vehicle ramp as the walking origin.
// No device location or route is requested by the app. Waze is driving only.
export function stationWalk(cp, station, navApp) {
  if (!inHK(cp) || !inHK(station)) return null;
  const from = cp.lat + "," + cp.lng, to = station.lat + "," + station.lng;
  return navApp === "apple"
    ? { app: "Apple Maps", url: `https://maps.apple.com/?saddr=${from}&daddr=${to}&dirflg=w` }
    : { app: "Google Maps", url: `https://www.google.com/maps/dir/?api=1&origin=${from}&destination=${to}&travelmode=walking` };
}
