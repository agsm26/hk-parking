import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHKTime } from "../core.js";
import { OFFER_RECHECK_DAYS, parkingOffers } from "../offers.js";

const curated = JSON.parse(readFileSync(new URL("../data/curated_carparks.json", import.meta.url)));
const holidays = new Set(["2026-09-18"]);
const hour = 3600e3;
const now = parseHKTime("2026-09-11 08:00");
const quote = (id, date, check = now) => {
  const arrival = parseHKTime(date);
  return parkingOffers({ id, kind: "offStreet" }, curated, arrival, arrival + hour, check, holidays);
};

test("mall offers preserve exact source, dated provenance and conditional spending tiers", () => {
  const offers = quote("osm:node/6217175675", "2026-09-11 10:00");
  assert.deepEqual(offers.map(o => [o.minimumSpendHKD, o.freeMinutes]), [[300, 120], [500, 180]]);
  for (const offer of offers) {
    assert.equal(offer.sourceURL, "https://ifc.com.hk/en/mall/parking/");
    assert.equal(offer.checkedOn, "2026-09-10");
    assert.equal(offer.validThrough, null);
    assert.equal(offer.status, "possible");
    assert.match(offer.terms.en, /same-day electronic spending/);
    assert.match(offer.terms.tc, /電子消費/);
    assert.ok(!Object.hasOwn(offer, "discountedTotal"));
  }
  assert.deepEqual(quote("ifc mall", "2026-09-11 10:00"), []);
  const elements = quote("tdc8p10", "2026-09-11 10:00");
  assert.equal(elements[1].minimumSpendHKD, null);
  assert.match(elements[0].terms.en, /up to five hours/);
  assert.match(elements[1].terms.en, /Two PREMIERE CINEMAS tickets/);
});

test("weekends, holidays and unknown calendars cannot be treated as normal weekdays", () => {
  const status = date => quote("tdc368p1", date).map(o => o.status);
  assert.deepEqual(status("2026-09-11 10:00"), ["possible", "outside-window"]);
  assert.deepEqual(status("2026-09-12 10:00"), ["outside-window", "possible"]);
  assert.deepEqual(status("2026-09-18 10:00"), ["outside-window", "possible"]);

  const from = parseHKTime("2026-09-14 10:00");
  const alias = { id: "canonical", altIds: ["tdc368p1"] };
  const unknown = parkingOffers(alias, curated, from, from + hour, now, new Set(["2025-09-18"]));
  assert.deepEqual(unknown.map(o => o.status), ["check-current-terms", "check-current-terms"]);
  assert.match(unknown[0].terms.en, /The Point members/);
});

test("expired, stale, distant and cross-midnight stays cannot be shown as potential offers", () => {
  const from = parseHKTime("2026-09-11 10:00");
  const cp = { id: "osm:node/6217175675" };
  const entry = curated.entries.find(e => e.carParkId === cp.id);
  const dated = { entries: [{ ...entry, parkingOffers: [{ ...entry.parkingOffers[0], validThrough: "2026-09-11" }] }] };
  assert.equal(parkingOffers(cp, dated, from, from + hour, now)[0].status, "possible");
  assert.equal(parkingOffers(cp, dated, from + 24 * hour, from + 25 * hour, now)[0].status, "outside-window");
  assert.ok(parkingOffers(cp, curated, from, from + hour, now + OFFER_RECHECK_DAYS * 24 * hour)
    .every(o => o.status === "check-current-terms"));
  assert.ok(parkingOffers(cp, curated, from + 90 * 24 * hour, from + 90 * 24 * hour + hour, now)
    .every(o => o.status === "check-current-terms"));
  assert.ok(quote(cp.id, "2026-09-11 23:30").every(o => o.status === "outside-window"));
});

test("malformed source, expiry, quote window or record yields no unsupported promo claim", () => {
  const from = parseHKTime("2026-09-11 10:00");
  const cp = { id: "osm:node/6217175675" };
  const entry = curated.entries.find(e => e.carParkId === cp.id);
  const offer = entry.parkingOffers[0];
  const check = (entryOverride, offerOverride) => parkingOffers(cp, {
    entries: [{ ...entry, ...entryOverride, parkingOffers: [{ ...offer, ...offerOverride }] }],
  }, from, from + hour, now);
  assert.deepEqual(check({ sourceURL: "javascript:alert(1)" }, {}), []);
  assert.deepEqual(check({ checkedOn: "2026-02-30" }, {}), []);
  assert.deepEqual(check({}, { validFrom: "2026-12-25", validThrough: "2026-12-24" }), []);
  assert.deepEqual(check({}, { freeMinutes: 0 }), []);
  assert.deepEqual(parkingOffers(cp, curated, from, from, now), []);
});
