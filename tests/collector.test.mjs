// In-memory HTTP fixtures, clock and archive. No live requests or file writes.
import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { archiveSummary, collect } from "../collect_patterns.mjs";
import { bytesToBase64, decodeSlice, hkDate, parseHKTime as hk, sliceFor } from "../core.js";
import { decodeDay, statusAt } from "../forecast.js";

const start = hk("2026-12-29 04:49:26"), minute = 60_000, hour = 60 * minute;
const header = "ParkingSpaceId,ParkingMeterStatus,OccupancyStatus\n";
const csv = header + "1,N,O\n2,N,V\n";
const meter = (at, body = csv) => new Response(body, { headers: at == null ? {} : {
  "Last-Modified": typeof at === "number" ? new Date(at).toUTCString() : at,
} });
const cars = (at, vacancy = 2) => Response.json({ results: [
  { park_Id: "12", privateCar: [{ vacancy, lastupdate: new Date(at).toISOString() }] },
] });
const directory = "data/patterns/";
const status = directory + "status.json";
const index = directory + "index.json";

function fixture(at = start) {
  const files = {
    [index]: { version: 1, ids: [], count: 0, slices: [] },
    "data/holidays.json": { dates: ["2026-12-25", "2026-12-26"] },
    "data/meter_zones.json": { index: { "meter:test": ["1", "2"] } },
  };
  const messages = [], writes = [], calls = { carParks: 0, meterZones: 0 };
  const f = {
    now: at, files, messages, writes, calls,
    carParks: () => cars(f.now),
    meterZones: () => meter(f.now),
    run: (trigger = "schedule", dry = false) => collect(dry, {
      env: { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: trigger, GITHUB_RUN_NUMBER: "193" },
      clock: () => f.now,
      wait: async ms => { f.now += ms; },
      fetcher: (url, options) => {
        assert.equal(options.redirect, "error");
        const key = url.includes("occupancystatus.csv") ? "meterZones" : "carParks";
        return f[key](++calls[key]);
      },
      read: path => files[path] ?? null,
      write: (path, text) => { writes.push(path); files[path] = JSON.parse(text); },
      log: Object.fromEntries(["log", "warn", "error"].map(level => [level, line => messages.push({ level, line })])),
    }),
  };
  return f;
}

test("a retry uses the recovered CSV timestamp, without refetching good car-park data", async () => {
  for (const [reason, first] of [
    ["missing_timestamp", () => meter(null)], ["missing_timestamp", () => meter("")],
    ["invalid_timestamp", () => meter("not a date")], ["future", () => meter(start + minute)],
    ["stale", () => meter(start - 5 * minute - 1000)], ["empty", () => meter(start, "")],
    ["http_error", () => new Response("", { status: 503 })],
  ]) {
    const f = fixture();
    f.meterZones = n => n === 1 ? first() : meter(f.now - 1000);
    const report = await f.run();
    const feed = report.feeds.meterZones;
    assert.equal(feed.reason, "ok");
    assert.equal(feed.firstReason, reason);
    assert.equal(feed.attempts, 2);
    assert.equal(feed.sourceAt, new Date(f.now - 1000).toISOString());
    assert.equal(feed.ageSeconds, 1);
    assert.equal(feed.validRows, 2);
    assert.equal(feed.completeZones, 1);
    assert.equal(feed.eligible, 1);
    assert.equal(report.added, 2);
    assert.equal(f.calls.carParks, 1);
  }
});

test("waiting for the other feed can expire a meter reading right at the five-minute limit", async () => {
  const f = fixture();
  f.carParks = async () => { await setImmediate(); f.now += 1000; return cars(f.now); };
  f.meterZones = n => meter(n === 1 ? start - 5 * minute : f.now - 5 * minute);
  const { feeds } = await f.run();
  assert.equal(feeds.carParks.durationMs, 1000);
  assert.equal(feeds.meterZones.firstReason, "stale");
  assert.equal(feeds.meterZones.ageAtReceiptSeconds, 300);
  assert.equal(feeds.meterZones.ageSeconds, 300);
  assert.equal(feeds.meterZones.reason, "ok");
  assert.deepEqual(f.calls, { carParks: 1, meterZones: 2 });
});

test("the other feed's delay cannot turn future-dated CSV headers into legitimate observations", async () => {
  const f = fixture();
  f.carParks = async () => { await setImmediate(); f.now += 10_000; return cars(f.now); };
  f.meterZones = () => meter(f.now + 1000);
  const report = await f.run();
  assert.equal(report.feeds.meterZones.reason, "future");
  assert.equal(report.feeds.meterZones.attempts, 3);
  assert.deepEqual(f.files[index].ids, ["12"]);
});

test("an unavailable car-park feed keeps valid meter observations and reports the HTTP failure separately", async () => {
  const f = fixture();
  f.carParks = () => new Response("temporarily unavailable", { status: 503 });
  const report = await f.run();
  assert.equal(report.feeds.carParks.reason, "http_error");
  assert.equal(report.feeds.carParks.httpStatus, 503);
  assert.equal(report.feeds.carParks.eligible, 0);
  assert.equal(report.feeds.meterZones.eligible, 1);
  assert.equal(report.feeds.meterZones.attempts, 1);
  assert.equal(report.feeds.meterZones.ageAtReceiptSeconds, 0);
  assert.equal(report.feeds.meterZones.ageSeconds, (f.now - start) / 1000);
  assert.deepEqual(f.files[index].ids, ["meter:test"]);
});

test("a retry crossing HK midnight rechecks both feeds and uses the new date's holiday rules", async () => {
  for (const day of [24, 26]) {
    const f = fixture(hk(`2026-12-${day} 23:59:58`));
    f.meterZones = n => meter(n === 1 ? null : f.now);
    const report = await f.run();
    assert.equal(report.hkDate, `2026-12-${day + 1}`);
    assert.equal(report.feeds.carParks.firstReason, "previous_hour");
    assert.deepEqual(f.calls, { carParks: 2, meterZones: 2 });
    if (day === 24) {
      assert.equal(report.day, "holiday");
      assert.equal(report.stale, true);
      assert.equal(report.hoursLast24, 0);
      assert.deepEqual(f.writes, [status]);
    } else {
      assert.equal(report.added, 2);
      assert.equal(report.hoursLast24, 1);
      assert.deepEqual(f.files[index].slices, ["2-00"]);
      assert.equal(f.files[directory + "2-00.json"].days[0].date, "2026-12-27");
    }
  }
});

test("repeated bad meter responses leave genuine car readings intact and never record a false full zone", async () => {
  for (const [reason, response] of [
    ["invalid_data", () => meter(start, "<html>Error</html>")],
    ["empty", () => meter(start, header)],
    ["incomplete", () => meter(start, header + "1,N,O\n")],
    ["incomplete", () => meter(start, csv + "2,N,O\n")],
    ["incomplete", () => meter(start, header + "1,N,O\n2,N,?\n")],
    ["no_active_bays", () => meter(start, header + "1,NU,O\n2,NU,O\n")],
    ["stale", () => meter(start - 6 * minute)],
    ["missing_timestamp", () => new Response(csv, { headers: { Date: new Date(start).toUTCString() } })],
  ]) {
    const f = fixture();
    f.meterZones = response;
    const report = await f.run();
    assert.equal(report.feeds.meterZones.reason, reason);
    assert.equal(report.meterZones, 0);
    assert.equal(report.feeds.meterZones.hoursLast24, 0);
    assert.equal(report.feeds.carParks.hoursLast24, 1);
    assert.equal(report.added, 1);
    assert.deepEqual(f.files[index].ids, ["12"]);
    assert.deepEqual(f.calls, { carParks: 1, meterZones: 3 });
    assert.ok(f.messages.some(m => m.level === "warn" && m.line.includes(reason)));
  }
});

test("a second pass fills gaps without changing any earlier observation", async () => {
  const f = fixture();
  f.carParks = () => cars(f.now, 0);
  f.meterZones = () => meter(null);
  await f.run();
  f.now += minute;
  f.carParks = () => cars(f.now, 5);
  f.meterZones = () => meter(f.now);
  const second = await f.run();
  assert.equal(second.added, 1);
  assert.equal(second.hoursLast24, 1);
  const slice = f.files[directory + "0-04.json"], ids = f.files[index].ids;
  const bytes = decodeDay(slice.days[0], slice.slice, ids.length);
  assert.equal(statusAt(bytes, ids.indexOf("12")), 1);
  assert.equal(statusAt(bytes, ids.indexOf("meter:test")), 2);
  assert.equal(decodeSlice(ids, slice.d)["12"].n, 1);
  f.writes.length = 0;
  f.now += minute;
  assert.equal((await f.run()).added, 0);
  assert.deepEqual(f.writes, []);
});

test("status retains the last automatic check through release pushes, manual checks and V3 migration", async () => {
  const f = fixture();
  const last = new Date(start - hour).toISOString();
  f.files[status] = { checkedAt: last, trigger: "schedule" };
  for (const trigger of ["push", "workflow_dispatch"]) {
    await f.run(trigger);
    assert.equal(f.files[status].lastScheduledAt, last);
    assert.equal(f.files[status].trigger, trigger);
    f.now += minute;
  }
  const report = await f.run();
  assert.equal(report.lastScheduledAt, new Date(f.now).toISOString());
  assert.equal(f.files[status].lastScheduledAt, report.lastScheduledAt);
  const clean = fixture();
  assert.equal((await clean.run("push")).lastScheduledAt, null);
});

test("coverage counts distinct real hours including full observations, excluding stale, empty and future rows", () => {
  const now = hk("2026-12-28 04:49:26");
  const slots = {};
  for (const [hoursAgo, bits] of [[0, 1], [2, 8], [3, 0], [4, 3], [23, 5], [24, 1], [-1, 1]]) {
    const at = now - hoursAgo * hour, key = sliceFor(at);
    slots[key] = { slice: key, version: 2, at: new Date(at).toISOString(),
      days: [{ date: hkDate(at), d: bytesToBase64([bits]) }] };
  }
  const idx = { ids: ["12", "meter:test"], slices: [...Object.keys(slots), "0-04"] };
  const summary = () => archiveSummary(now, idx, key => slots[key]);
  assert.deepEqual(summary(), { latest: now, hoursLast24: 3, carParks: 2, meterZones: 2 });
  slots["0-04"].version = 1;
  assert.equal(summary().latest, now - 2 * hour);
});

test("dead feeds produce sanitized diagnostics, fail the job and keep the last valid status and history", async () => {
  const f = fixture();
  await f.run();
  const previous = structuredClone(f.files);
  f.writes.length = 0;
  f.meterZones = () => { throw new Error("sensitive URL and body"); };
  f.carParks = () => { throw new DOMException("private payload", "TimeoutError"); };
  await assert.rejects(f.run(), /No fresh/);
  const error = JSON.parse(f.messages.at(-1).line);
  assert.equal(error.feeds.carParks.reason, "timeout");
  assert.equal(error.feeds.meterZones.reason, "network_error");
  assert.doesNotMatch(JSON.stringify(f.messages), /sensitive|private payload|ParkingSpaceId|meter:test/);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.files, previous);
});

test("missing calendar blocks writes and dry checks preview the incoming hour without persisting it", async () => {
  const f = fixture();
  const preview = await f.run("schedule", true);
  assert.equal(preview.hoursLast24, 1);
  assert.equal(preview.added, 2);
  assert.deepEqual(f.writes, []);
  delete f.files["data/holidays.json"];
  await assert.rejects(f.run(), /calendar/);
  assert.deepEqual(f.writes, []);
});
