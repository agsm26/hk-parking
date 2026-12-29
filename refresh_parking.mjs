// Rebuild the two Transport Department directories together, with no live
// vacancy data. Leave existing bundles alone if a feed looks truncated.
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { FEED_FORMAT, inHK, meterZones, normalizeInfo } from "./core.js";

const directory = new URL("./data/", import.meta.url);
const meters = "https://resource.data.one.gov.hk/td/psiparkingspaces/spaceinfo/parkingspaces.csv";
const info = "https://api.data.gov.hk/v1/carpark-info-vacancy?data=info&lang=";

async function download(url, csv = false) {
  const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error("Parking directory HTTP " + r.status);
  return csv ? r.text() : (await r.json()).results;
}

export function verifyDirectory(rows, previous, minimum) {
  if (rows.length < Math.max(minimum, previous.length * 0.9)) throw new Error("Directory shrank unexpectedly");
  if (new Set(rows.map(r => r.id)).size !== rows.length ||
      rows.some(r => !r.id || !inHK(r) || !(r.name?.en || r.name?.tc))) {
    throw new Error("Missing location or invalid directory ID");
  }
}

export function buildDirectory(en, tc, csv, at, previousMeters, previousParks) {
  if (![en, tc].every(rows => Array.isArray(rows) && rows.length >= 400)) throw new Error("Incomplete bilingual source");
  // Reject a bad translation feed before generic display names can qualify
  // as translations or make unrelated nearby car parks look like twins.
  const named = rows => {
    const valid = rows.filter(r => typeof r?.name === "string" && r.name.trim());
    if (valid.length < rows.length * 0.9) throw new Error("Missing translations");
    return valid;
  };
  const m = meterZones(csv);
  const carparks = normalizeInfo(named(en), named(tc)).map(p => ({
    ...p, contact: null, photoURL: null, website: null,
  }));
  verifyDirectory(m.zones, previousMeters, 900);
  verifyDirectory(carparks, previousParks, 400);
  if (carparks.filter(p => p.name.en && p.name.tc).length < carparks.length * 0.9) throw new Error("Missing translations");
  const bays = Object.values(m.index).flat();
  // A truncated file may still have at least one row for every street.
  const previousBays = previousMeters.reduce((total, zone) => total + (zone.bayCount ?? 0), 0);
  if (bays.length < Math.max(10000, previousBays * 0.9) || new Set(bays).size !== bays.length ||
      m.zones.some(z => m.index[z.id]?.length !== z.bayCount)) throw new Error("Invalid bay index");
  return {
    "meter_zones.json": { at, source: meters, ...m },
    "carparks.json": { at, source: [info + "en_US", info + "zh_TW"], format: FEED_FORMAT, carparks },
  };
}

async function main() {
  const old = name => {
    const file = new URL(name, directory);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  };
  const [en, tc, csv] = await Promise.all([download(info + "en_US"), download(info + "zh_TW"), download(meters, true)]);
  const bundles = buildDirectory(en, tc, csv, Date.now(), old("meter_zones.json").zones || [], old("carparks.json").carparks || []);
  for (const [name, bundle] of Object.entries(bundles)) {
    const temp = new URL("." + name + ".tmp", directory);
    writeFileSync(temp, JSON.stringify(bundle) + "\n");
    renameSync(temp, new URL(name, directory));
  }
  console.log(bundles["carparks.json"].carparks.length, "car parks,", bundles["meter_zones.json"].zones.length, "meter zones");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
