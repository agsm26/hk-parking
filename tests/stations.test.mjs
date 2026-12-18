import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_FILTER, inHK } from "../core.js";
import { STATIONS, stationMatches, stationParking, stationWalk } from "../stations.js";

test("station pilot has unique, bilingual in-bounds references and attributed listings", () => {
  const curated = JSON.parse(readFileSync(new URL("../data/curated_carparks.json", import.meta.url)));
  assert.equal(STATIONS.length, 7);
  assert.equal(new Set(STATIONS.map(s => s.id)).size, STATIONS.length);
  for (const s of STATIONS) {
    assert.ok(inHK(s));
    assert.equal(stationMatches(s.tc, "en")[0].title, s.en);
    assert.equal(stationMatches("MTR " + s.en, "tc")[0].title, s.tc);
    if (s.carParkId) assert.match(s.carParkId, /^tdc8p\d+$/);
    else {
      const record = curated.entries.find(r => r.sourceURL === s.offer.source);
      assert.equal(record.checkedOn, s.offer.checkedOn);
      assert.match(record.feeEN, /MTR Park & Ride/);
    }
  }
  assert.equal(stationMatches("HK Station", "tc")[0].title, "香港站");
  assert.equal(stationMatches("港铁荃湾西", "en")[0].title, "Tsuen Wan West Station");
  assert.deepEqual(stationMatches("unlisted", "tc"), []);
});

test("comparison uses Find order, vacancy, hard filters and 1 km limit for car parks", () => {
  const row = { level: "available", dist: 500, score: 45, cp: { facilities: [] }, estHourly: 23 };
  const first = { ...row, dist: 1000, level: "limited" };
  const second = { ...row, dist: 45, cp: { facilities: ["evCharger"] } };
  const third = { ...row, dist: 85 };
  const ranked = [{ ...row, dist: 1001 }, { ...row, dist: null }, { ...row, score: 0 },
    { ...row, level: "full" }, { ...row, level: "unknown" }, { ...row, stay: { tooLong: true } },
    { ...row, cp: { kind: "onStreetMeter" } }, first, second, third, row];
  const f = DEFAULT_FILTER();
  assert.deepEqual(stationParking(ranked, f), [first, second, third]);
  assert.deepEqual(stationParking(ranked, { ...f, maxHourlyRateHKD: 22 }), []);
  assert.deepEqual(stationParking(ranked, { ...f, requiresListedCharger: true }), [second]);
  assert.deepEqual(stationParking(ranked, { ...f, maxDistanceMetres: 250 }), [second, third]);
});

test("walking links carry two public endpoints, no driving gate or current location", () => {
  const station = STATIONS.find(s => s.id === "hong-kong");
  const cp = { lat: 22.28592, lng: 114.15751, entrance: { lat: 22.285, lng: 114.157, verified: true } };
  const apple = new URL(stationWalk(cp, station, "apple").url);
  assert.equal(apple.hostname, "maps.apple.com");
  assert.equal(apple.searchParams.get("saddr"), "22.28592,114.15751");
  assert.equal(apple.searchParams.get("daddr"), "22.28467,114.15821");
  assert.equal(apple.searchParams.get("dirflg"), "w");
  for (const app of ["google", "waze"]) {
    const link = new URL(stationWalk(cp, station, app).url);
    assert.equal(link.hostname, "www.google.com");
    assert.equal(link.searchParams.get("origin"), "22.28592,114.15751");
    assert.equal(link.searchParams.get("destination"), "22.28467,114.15821");
    assert.equal(link.searchParams.get("travelmode"), "walking");
  }
  assert.equal(stationWalk({}, station, "apple"), null);
  assert.equal(stationWalk(cp, { lat: 52, lng: -1 }, "apple"), null);
});
