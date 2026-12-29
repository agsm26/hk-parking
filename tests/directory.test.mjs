// Offline release checks for the bundled Transport Department directories.
// Import the refresh helpers without invoking their command-line downloader.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as C from "../core.js";
import { buildDirectory, verifyDirectory } from "../refresh_parking.mjs";

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const directory = read("../data/carparks.json"), meters = read("../data/meter_zones.json");
const parks = directory.carparks, zones = meters.zones;
const infoURL = "https://api.data.gov.hk/v1/carpark-info-vacancy?data=info&lang=";
const meterURL = "https://resource.data.one.gov.hk/td/psiparkingspaces/spaceinfo/parkingspaces.csv";

test("the bundled directories are a matched release, use the app schema and have unambiguous IDs", () => {
  assert.equal(directory.format, C.FEED_FORMAT);
  assert.ok(Number.isSafeInteger(directory.at) && directory.at > 0);
  assert.equal(meters.at, directory.at);
  assert.deepEqual(directory.source, [infoURL + "en_US", infoURL + "zh_TW"]);
  assert.equal(meters.source, meterURL);
  verifyDirectory(parks, [], 400);
  verifyDirectory(zones, [], 900);
  const ids = [...parks, ...zones].flatMap(cp => [cp.id, ...(cp.altIds ?? [])]);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every(id => typeof id === "string" && id.trim() && !(id in Object.prototype)));
  assert.ok(parks.every(cp => !cp.id.startsWith("meter:") && cp.sources.includes("transportDepartmentOneStop")));
  assert.ok(zones.every(cp => cp.id.startsWith("meter:") && cp.sources.includes("transportDepartmentMeters")));
  const bilingual = parks.filter(p => p.name.en && p.name.tc && p.name.en !== "Car park" && p.name.tc !== "停車場");
  assert.ok(bilingual.length >= parks.length * 0.9);
  assert.equal(C.mergeSameCarPark(parks).length, parks.length);
});

test("offline directory records never supply vacancy or imply confirmed spaces", () => {
  const records = [...parks, ...zones].map(cp => {
    assert.equal(cp.contact, null);
    assert.equal(cp.website, null);
    assert.equal(cp.photoURL, null);
    assert.doesNotMatch(JSON.stringify(cp),
      /"(?:vacancy\w*|hasSpace|updatedAt|lastupdate|occupancyStatus|parkingMeterStatus|occupancyDateChanged)"\s*:/i);
    return { cp, vac: C.vacancyFor({}, cp) };
  });
  const ranked = C.rank(records, { origin: C.HK.centre, now: directory.at, stayMinutes: 60 }, "lowestCost");
  assert.equal(ranked.length, records.length);
  for (const r of ranked) {
    assert.equal(r.level, "unknown");
    assert.equal(r.fresh, "none");
    assert.equal(C.isParkingOption(r), false);
    assert.ok(Number.isFinite(r.dist));
    if (r.stay) assert.ok(Number.isFinite(r.stay.total) && r.stay.total >= 0);
  }
});

test("every bundled bay maps to one section, and meterReadings resolves the same sections", () => {
  assert.deepEqual(Object.keys(meters.index).sort(), zones.map(z => z.id).sort());
  const seen = new Set();
  const rows = ["ParkingSpaceId,ParkingMeterStatus,OccupancyStatus"];
  for (const zone of zones) {
    const bays = meters.index[zone.id];
    assert.ok(bays.length > 0);
    assert.equal(zone.bayCount, bays.length);
    assert.equal(zone.capacity.privateCar.total, bays.length);
    if (zone.fees.privateCar) {
      const unit = zone.fees.privateCar.meterUnitMinutes;
      assert.ok(Number.isSafeInteger(unit) && unit > 0);
      assert.ok(C.tariffOf(zone).rules.every(rule => rule.unit === unit));
    }
    bays.forEach((id, i) => {
      assert.ok(id.trim() && !seen.has(id));
      seen.add(id);
      rows.push(`${id},N,${i === 0 ? "V" : "O"}`);
    });
  }
  assert.ok(seen.size >= 10000);
  const simulated = C.meterReadings(rows.join("\n"), meters.index, meters.at);
  for (const zone of zones) assert.equal(simulated[zone.id].privateCar.count, 1);
});

test("directory validation rejects truncated data, duplicate IDs, missing names and non-HK coordinates", () => {
  const good = { id: "12", name: { en: "Example" }, ...C.HK.centre };
  const previous = Array.from({ length: 10 }, (_, i) => ({ ...good, id: String(i) }));
  verifyDirectory(previous.slice(1), previous, 1);
  assert.throws(() => verifyDirectory(previous.slice(2), previous, 1));
  assert.throws(() => verifyDirectory([good], [], 2));
  assert.throws(() => verifyDirectory([good, { ...good }], [], 2));
  for (const changes of [{ id: "" }, { name: {} }, { lat: 0 }, { lng: NaN }]) {
    assert.throws(() => verifyDirectory([{ ...good, ...changes }], [], 1));
  }
});

// Exercise production minimums without making the test depend on a particular
// directory size. Mix one real bilingual fixture with synthetic locations.
const filler = Array.from({ length: 400 }, (_, i) => ({
  park_Id: "p" + i, name: "Fixture garage " + i, latitude: 22.32, longitude: 114.17,
}));
const original = lang => read(`./fixture_info_${lang}.json`).results.find(r => r.park_Id === "12");
const en = [...filler, { ...original("en"), vacancy: 27, renditionUrls: { carpark_photo: "https://example.org/photo" } }];
const tc = [...filler.map((p, i) => ({ ...p, name: "測試停車場" + i })), original("tc")];
const csv = ["ParkingSpaceId,Street,Street_tc,Latitude,Longitude,VehicleType,LPP,OperatingPeriod,TimeUnit,PaymentUnit",
  ...Array.from({ length: 10000 }, (_, i) =>
    `${i}A,ROAD ${i % 1000},測試道${i % 1000},22.32,114.17,A,120,H,30,4`),
].join("\n");
const at = C.parseHKTime("2026-12-29 10:00:00");

test("directory refresh preserves the bilingual core data, strips contact and media, and keeps actual billing units", () => {
  const pair = buildDirectory(en, tc, csv, at, [], []);
  const cars = pair["carparks.json"], sections = pair["meter_zones.json"];
  assert.equal(cars.at, at);
  assert.equal(sections.at, at);
  assert.equal(cars.format, C.FEED_FORMAT);
  const amoy = cars.carparks.find(p => p.id === "12");
  const [expected] = C.normalizeInfo([en.at(-1)], [tc.at(-1)]);
  assert.deepEqual(amoy, { ...expected, contact: null, website: null, photoURL: null });
  assert.equal(amoy.name.tc, "淘大商場");
  assert.equal(amoy.fees.privateCar.hourly[0].price, 25);
  assert.equal(amoy.vacancy, undefined);
  assert.equal(sections.zones.length, 1000);
  assert.equal(sections.zones[0].bayCount, 10);
  const bill = C.parkingBill(sections.zones[0], at, at);
  assert.equal(bill.total, 4);
  assert.equal(bill.nextAt, at + 30 * 60e3);
});

test("the paired refresh rejects incomplete translations, truncated meter CSV and duplicate bay IDs", () => {
  assert.throws(() => buildDirectory(en, tc.slice(0, 399), csv, at, [], []));
  const unrelated = tc.map((r, i) => i < 100 ? { ...r, park_Id: "other" + i } : r);
  assert.throws(() => buildDirectory(en, unrelated, csv, at, [], []));
  assert.throws(() => buildDirectory(en, tc, csv.slice(0, csv.lastIndexOf("\n")), at, [], []));
  assert.throws(() => buildDirectory(en, tc, csv.replace("\n9999A,", "\n0A,"), at, [], []));
});

test("generic labels for blank source names cannot conceal missing translations", () => {
  const incomplete = (rows, from) => rows.map((r, i) => i >= from && i < from + 25 ? { ...r, name: " " } : r);
  // Each language is over 90% complete, but different names are missing.
  assert.throws(() => buildDirectory(incomplete(en, 0), incomplete(tc, 25), csv, at, [], []), /Missing translations/);
  const missing = incomplete(incomplete(en, 0), 25);
  assert.throws(() => buildDirectory(missing, tc, csv, at, [], []), /Missing translations/);
  // A small gap uses each real Traditional Chinese name; neighbouring sites
  // cannot be merged just because both had an empty English label.
  const records = buildDirectory(incomplete(en, 0), tc, csv, at, [], [])["carparks.json"].carparks;
  for (const i of [0, 1]) {
    const park = records.find(p => p.id === filler[i].park_Id);
    assert.equal(C.t("en", park.name), tc[i].name);
  }
});

test("the zone count alone cannot conceal a large reduction in indexed bays", () => {
  const previous = bayCount => Array.from({ length: 1000 }, () => ({ bayCount }));
  // Same 1,000 sections and 10,000 candidate bays in each case.
  assert.doesNotThrow(() => buildDirectory(en, tc, csv, at, previous(11), []));
  assert.throws(() => buildDirectory(en, tc, csv, at, previous(12), []), /Invalid bay index/);
});
