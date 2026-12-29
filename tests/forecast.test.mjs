// Pure, in-memory observations. Never touches the scheduled job's output.
import test from "node:test";
import assert from "node:assert/strict";
import { decodeSlice, encodeSlice, parseHKTime as hk } from "../core.js";
import { collectionReport, foldHistory, publishReport, sampleFeeds } from "../collect_patterns.mjs";
import { arrivalEstimate, arrivalProgress, arrivalText, dayStatus, recentPatterns } from "../forecast.js";

const holidays = new Set(["2026-01-01", "2026-10-01", "2027-01-01"]);
const dates = ["2026-08-20", "2026-08-21", "2026-08-24", "2026-08-25",
  "2026-08-26", "2026-08-27", "2026-08-28", "2026-08-31"];
const now = hk("2026-09-02 16:00"), arrival = hk("2026-09-02 17:00");
const empty = { version: 1, count: 0, ids: [], slices: [] };
const parking = (id, vacancy, lastupdate, vacancy_type = "A") =>
  ({ park_Id: id, privateCar: [{ vacancy_type, vacancy, lastupdate }] });
const samples = (time, ...rows) => sampleFeeds(hk(time), { results: rows });

function history(counts) {
  let index = empty, slice;
  counts.forEach((count, i) => {
    const time = dates[i] + " 17:15";
    const sample = samples(time, parking("12", count, time));
    ({ index, slice } = foldHistory(index, slice, sample, hk(time), holidays));
  });
  return { ids: index.ids, slice, now, arrival, holidays };
}

test("an unrelated update cannot revive a stale car park in the typical-hour chart", () => {
  const { slice } = history([1, 1, 1, 1]);
  const ids = ["12", "missing"];
  const average = { typ: 10, tight: 0, n: 20 };
  slice.d = encodeSlice(ids, { "12": average, missing: average });
  assert.deepEqual(recentPatterns(ids, slice, now), { "12": average });
  const twoDates = slice.days.slice(0, 2);
  slice.days = [...twoDates, twoDates[0]];
  assert.deepEqual(recentPatterns(ids, slice, now), {});
  slice.version = 1;
  assert.deepEqual(recentPatterns(ids, slice, now).missing, average);
  assert.deepEqual(recentPatterns(ids, slice, now + 60 * 86400e3), {});
});

test("collector accepts only fresh same-hour private-car readings and dated meter snapshots", () => {
  const time = "2026-09-02 17:02";
  const result = samples(time, parking("good", 7, time), parking("indicator", 0, time, "B"),
    parking("late", 0, "2026-09-02 16:59"), parking("future", 2, "2026-09-02 17:03"),
    parking("unknown", -1, time), parking("old", 2, "2026-09-01 17:02"), parking("missing", 2, null));
  assert.deepEqual([...result.keys()], ["good", "indicator"]);
  assert.equal(result.get("indicator").hasSpace, false);
  assert.equal(samples("2026-09-02 17:10", parking("stale", 3, time)).size, 0);
  const csv = "ParkingSpaceId,ParkingMeterStatus,OccupancyStatus\n1,N,V\n2,N,O\n";
  const meters = modified => sampleFeeds(hk(time), null, { csv, modified }, { "meter:test": ["1", "2"] });
  assert.equal(meters(hk(time)).get("meter:test").count, 1);
  assert.equal(meters(null).size, 0);
  assert.equal(meters(hk(time) - 600_000).size, 0);
  assert.equal(sampleFeeds(hk(time), null, { csv: csv + "1,N,O\n", modified: hk(time) },
    { "meter:duplicate": ["1", "2"] }).size, 0);
  for (const bay of ["", "3,N,?"]) {
    assert.equal(sampleFeeds(hk(time), null, { csv: csv + bay, modified: hk(time) },
      { "meter:partial": ["1", "2", "3"] }).size, 0);
  }
});

test("a repeated run fills holes without double-counting, losing IDs or promoting legacy averages", () => {
  const time = "2026-09-02 17:16";
  const ids = ["12", "21", "22", "23", "24"];
  const index = { version: 1, ids, slices: ["0-17"], count: ids.length };
  const prev = { version: 1, slice: "0-17", at: "2026-09-01T09:17:00Z", places: 1,
    d: encodeSlice(ids, { "12": { typ: 8, tight: 0, n: 19 } }) };
  const sample = samples(time, parking("12", 1, time), parking("24", 0, time));
  const first = foldHistory(index, prev, sample, hk(time), holidays);
  assert.equal(first.slice.days.length, 1);
  assert.equal(foldHistory(index, first.slice, sample, hk(time), holidays), null);
  const later = "2026-09-02 17:45";
  const more = samples(later, parking("12", 3, later), parking("newid", 4, later));
  const second = foldHistory(index, first.slice, more, hk(later), holidays);
  assert.deepEqual(second.index.ids, [...ids, "newid"]);
  assert.equal(second.added, 1);
  assert.equal(second.slice.days.length, 1);
  assert.equal(decodeSlice(second.index.ids, second.slice.d)["12"].n, 20);
  assert.equal(arrivalEstimate("12", { ids: second.index.ids, slice: second.slice,
    now: hk("2026-09-03 14:00"), arrival: hk("2026-09-03 17:10"), holidays }).kind, "insufficient");
  assert.throws(() => foldHistory(index, null, sample, hk(time), holidays), /missing slice/);
  assert.throws(() => foldHistory(index, { ...prev, d: "?" }, sample, hk(time), holidays), /Invalid pattern/);
  assert.throws(() => foldHistory(index, { ...first.slice, days: [{ date: "2026-08-20", d: "bad" }] },
    sample, hk(time), holidays), /Invalid dated/);
  assert.equal(foldHistory(index, prev, sample, hk(time), new Set(["2026-09-02"])), null);
});

test("holiday checks with an old archive leave history untouched until the first eligible hour", () => {
  const calendar = new Set(["2026-12-25", "2026-12-26"]);
  const latest = hk("2026-12-18 15:24");
  for (const date of ["2026-12-25", "2026-12-26", "2026-12-27"]) {
    const time = date + " 00:24", at = hk(time);
    const sample = samples(time, parking("12", 1, time));
    const update = foldHistory(empty, null, sample, at, calendar);
    const report = collectionReport(at, dayStatus(date, calendar), sample, update?.added ?? 0,
      update ? at : latest, "schedule", "178");
    assert.equal(report.hkDate, date);
    assert.equal(report.trigger, "schedule");
    assert.equal(report.run, 178);
    assert.equal(report.carParks, 1);
    if (date === "2026-12-27") {
      assert.deepEqual(update.slice.days.map(row => row.date), [date]);
      assert.equal(report.added, 1);
      assert.equal(report.stale, false);
    } else {
      assert.equal(update, null);
      assert.equal(report.added, 0);
      assert.equal(report.latestObservation, new Date(latest).toISOString());
      assert.equal(report.stale, true);
    }
  }
});

test("the holiday exception still rejects dead feeds, missing calendars and stale ordinary days", () => {
  const sample = new Map([["meter:test", {}]]);
  assert.throws(() => collectionReport(now, "holiday", new Map(), 0, now), /No fresh/);
  assert.throws(() => collectionReport(now, "calendar", sample, 0, now), /calendar/);
  for (const old of [0, now - 72 * 3600e3 - 1]) {
    assert.throws(() => collectionReport(now, "normal", sample, 0, old), /72 hours/);
  }
  const report = collectionReport(now, "normal", sample, 0, now - 72 * 3600e3);
  assert.equal(report.meterZones, 1);
  assert.equal(report.carParks, 0);
});

test("the first automatic check is visible even after a manual run, without redundant builds", () => {
  const sample = new Map([["12", {}]]);
  const check = (trigger, minutes) => collectionReport(now + minutes * 60e3, "holiday", sample, 0, now, trigger);
  const first = check("schedule", 24), second = check("schedule", 54);
  assert.ok(publishReport(first, null));
  assert.ok(publishReport(first, check("push", 10)));
  assert.ok(publishReport(first, check("workflow_dispatch", 10)));
  assert.ok(!publishReport(second, first));
  assert.ok(publishReport(second, { ...first, meterZones: 100 }));
  assert.ok(publishReport({ ...second, day: "normal", added: 1 }, first));
  assert.ok(publishReport(check("schedule", 84), first));
});

test("arrival reports observed days, frequency, source and age independently of current availability", () => {
  assert.equal(arrivalEstimate("12", history([1, 1, 1])).kind, "insufficient");
  const result = arrivalEstimate("12", history([1, 0, 2, 3]));
  assert.deepEqual(result, { kind: "usuallyFree", samples: 4, withSpaces: 3, latest: dates[3],
    source: "carparks", confidence: "low" });
  assert.match(arrivalText(result, "en"), /3 of 4.*Low confidence.*2026-08-25/);
  assert.match(arrivalText(result, "tc"), /4 個同類日子.*3 日.*2026-08-25/);
  assert.equal(arrivalProgress(result, "en"), "4/4 comparable days");
  const mixed = arrivalEstimate("12", history([1, 0, 1, 0]));
  assert.equal(mixed.kind, "mixed");
  const sparse = arrivalEstimate("12", history([0, 0, 0, 1, 0, 0, 0, 0]));
  assert.equal(sparse.kind, "usuallyFull");
  assert.equal(sparse.confidence, "moderate");
  assert.equal(arrivalProgress(sparse, "tc"), "8 個同類日子（最少 4 日）");
});

test("readiness is local to a site and excludes holidays, old dates and contradictory reports", () => {
  const data = history([0, 0, 0, 0, 0, 0]);
  data.ids.push("other", "alias");
  data.altIds = ["alias"];
  data.slice.days[0].date = "2026-06-01";
  data.holidays = new Set(["2026-08-21"]);
  data.slice.days[2].d = "IQ=="; // 12 full, alias available, conflicting date
  data.slice.days[3].d = "BQ=="; // 12 and other both full
  const result = arrivalEstimate("12", data);
  assert.equal(result.kind, "insufficient");
  assert.equal(result.reason, "partial");
  assert.equal(result.samples, 3);
  assert.equal(result.latest, dates[5]);
  assert.equal(result.confidence, null);
  assert.equal(result.withSpaces, null);
  assert.equal(arrivalProgress(result, "en"), "3/4 comparable days");
  assert.equal(arrivalProgress(result, "tc"), "3/4 個同類日子");
  assert.doesNotMatch(arrivalText(result, "en"), /usually|spaces reported|confidence/i);
  assert.equal(arrivalEstimate("other", { ...data, altIds: [] }).samples, 1);
  assert.equal(arrivalProgress(arrivalEstimate("absent", { ...data, altIds: [] }), "en"), "0/4 comparable days");
});

test("zero dated records are different from bad data or an ineligible arrival", () => {
  const data = history([1, 1, 1]);
  const check = overrides => arrivalEstimate("12", { ...data, ...overrides });
  for (const reading of [check({ missing: true, slice: undefined }), check({ slice: { ...data.slice, version: 1 } })]) {
    assert.equal(reading.reason, "missing");
    assert.equal(arrivalProgress(reading, "en"), "0/4 comparable days");
  }
  for (const reading of [
    check({ slice: null }), check({ ids: ["12", "12"] }),
    check({ slice: { ...data.slice, days: [...data.slice.days, data.slice.days[0]] } }),
    check({ holidays: new Set(["2026-09-02"]) }), check({ holidays: null }), check({ vehicleType: "motorCycle" }),
  ]) {
    assert.equal(reading.confidence, null);
    assert.equal(arrivalProgress(reading, "en"), "");
  }
});

test("a complete but stale set of dates is not enough for an arrival estimate", () => {
  const data = history([1, 0, 2, 3]);
  const check = day => arrivalEstimate("12", { ...data, now: hk(day + " 16:00"), arrival: hk(day + " 17:00") });
  const stale = check("2026-09-17");
  assert.equal(stale.kind, "stale");
  assert.equal(stale.confidence, null);
  assert.equal(arrivalProgress(stale, "en"), "4/4 comparable days");
  assert.match(arrivalText(stale, "en"), /too old.*2026-08-25/);
  assert.match(arrivalText(stale, "tc"), /過時.*2026-08-25/);
  assert.equal(check("2026-10-27").samples, 0);
});

test("dates, not merged IDs, count as independent observations, and conflicts abstain", () => {
  const input = history([1, 2, 3, 4]);
  input.ids.push("alt");
  input.altIds = ["alt"];
  for (const day of input.slice.days) day.d = "Cg=="; // both positive
  assert.equal(arrivalEstimate("12", input).samples, 4);
  input.slice.days[0].d = "Bg=="; // conflicting alias
  assert.equal(arrivalEstimate("12", input).kind, "insufficient");
  input.slice.days[0].d = "CA=="; // alias alone
  assert.equal(arrivalEstimate("12", input).samples, 4);
});

test("only distinct prior days inside the rolling window qualify", () => {
  const data = history([1, 1, 1, 1]);
  data.slice.days[0].date = "2026-06-01";
  assert.equal(arrivalEstimate("12", data).kind, "insufficient");
  assert.equal(arrivalEstimate("12", data).samples, 3);
  data.slice.days[0].date = dates[0];
  data.slice.days[3].date = "2026-09-02";
  data.slice.at = "2026-09-02T09:01:00Z";
  data.now = hk("2026-09-02 17:02");
  data.arrival = hk("2026-09-02 17:30");
  assert.equal(arrivalEstimate("12", data).kind, "insufficient");
  assert.equal(arrivalEstimate("12", data).samples, 3);

  const full = history(Array(8).fill(1));
  const index = { version: 1, ids: full.ids, count: 1, slices: ["0-17"] };
  const time = "2026-09-01 17:05";
  const sample = samples(time, parking("12", 0, time));
  const { slice } = foldHistory(index, full.slice, sample, hk(time), holidays);
  assert.equal(slice.days.length, 8);
  assert.equal(slice.days[0].date, dates[1]);
  assert.equal(arrivalEstimate("12", { ...full, slice }).withSpaces, 7);
});

test("the local hour after Friday midnight uses Saturday recordings, with one source per ID", () => {
  const data = { ids: ["meter:first"], holidays, now: Date.parse("2026-09-04T15:45:00Z"),
    arrival: Date.parse("2026-09-04T16:15:00Z"), slice: {
      version: 2, at: "2026-08-28T16:21:00Z", slice: "1-00",
      days: [8, 15, 22, 29].map(day => ({ date: "2026-08-" + String(day).padStart(2, "0"), d: "Ag==" })),
    } };
  const result = arrivalEstimate("meter:first", data);
  assert.equal(result.kind, "usuallyFree");
  assert.equal(result.source, "meters");
  assert.equal(arrivalEstimate("12", { ...data, altIds: ["meter:first"] }).kind, "insufficient");
});

test("holidays, unsupported vehicle classes, malformed data and sparse or stale evidence abstain", () => {
  const data = history([1, 2, 0, 2]);
  const check = overrides => arrivalEstimate("12", { ...data, ...overrides }).kind;
  assert.equal(check({ holidays: new Set(["2026-09-02"]) }), "holiday");
  assert.equal(check({ holidays: new Set(["2026-08-24"]) }), "insufficient");
  assert.equal(check({ holidays: new Set(["2027-01-01"]) }), "calendar");
  assert.equal(check({ vehicleType: "motorCycle" }), "unsupported");
  assert.equal(check({ arrival: hk("2026-09-05 17:10") }), "insufficient"); // Saturday
  assert.equal(check({ arrival: hk("2026-09-02 18:10") }), "insufficient");
  assert.equal(check({ arrival: hk("2026-10-20 17:00") }), "horizon");
  const changed = slice => check({ slice: { ...data.slice, ...slice } });
  assert.equal(changed({ version: 1 }), "insufficient");
  assert.equal(changed({ days: Array(4).fill(data.slice.days[0]) }), "insufficient");
  assert.equal(changed({ at: "2027-06-03T09:00:00Z" }), "insufficient");
  assert.equal(changed({ days: [{ date: dates[0], d: "Aw==" }] }), "insufficient");
  const stale = { now: hk("2026-09-17 16:00"), arrival: hk("2026-09-17 17:00") };
  assert.equal(check(stale), "stale");
  // A recent collection for an unrelated car park does not refresh our own dates.
  assert.equal(check({ ...stale, slice: { ...data.slice, at: "2026-09-16T09:00:00Z" } }), "stale");
});
