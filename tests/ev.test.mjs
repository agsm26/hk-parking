import { test } from "node:test";
import assert from "node:assert/strict";
import { evAvailability, evAgeText, FRESH, DEFAULT_FILTER, isParkingOption, matchesFilter } from "../core.js";

const now = Date.parse("2026-08-31T16:37:16+08:00");
const cp = { facilities: ["evCharger"], capacity: { privateCar: { ev: 5 } } };
const read = (evCount, updatedAt = now) => evAvailability(cp, "privateCar", { count: 138, evCount, updatedAt }, now);

test("a listed charger, EV bay capacity and reported EV vacancies are independent", () => {
  assert.deepEqual(read(0), { chargerListed: true, bays: 5, free: 0, fresh: "live", updatedAt: now });
  assert.equal(read(null).free, null);
  assert.equal(read(null).updatedAt, null, "general vacancy time does not date an absent EV count");
  assert.equal(read(3, null).free, null);
  assert.equal(read(-1).free, null);
  const motorCycle = evAvailability(cp, "motorCycle", null, now);
  assert.equal(motorCycle.chargerListed, true);
  assert.equal(motorCycle.bays, null, "do not reuse private-car capacity");
  const noListing = { facilities: [], capacity: {} };
  const fromVacancy = evAvailability(noListing, "privateCar", { evCount: 2, updatedAt: now }, now);
  assert.equal(fromVacancy.free, 2);
  assert.equal(fromVacancy.chargerListed, false);
  assert.equal(fromVacancy.bays, null);
  assert.equal(evAvailability(noListing, "privateCar", null, now), null);
});

test("EV detail reports age and stops displaying expired counts", () => {
  const live = read(2, now - 2 * 60e3);
  assert.equal(evAgeText(live, now, "en"), "Updated 2 min ago");
  assert.equal(evAgeText(live, now, "tc"), "2 分鐘前更新");
  assert.equal(read(2, now - FRESH.stale).free, 2);
  const stale = read(2, now - FRESH.stale - 1);
  assert.equal(stale.free, null);
  assert.equal(stale.bays, 5);
  assert.equal(stale.fresh, "stale");
  assert.equal(evAgeText(stale, now, "en"), "Last update 1 h ago");
  assert.equal(evAgeText(read(null), now, "en"), "");
});

test("charging-required recommendations need a listed charger and reject reported zero EV spaces", () => {
  const charging = { ...DEFAULT_FILTER(), requiresListedCharger: true };
  const browse = { ...DEFAULT_FILTER(), evCharging: true };
  const r = { cp, reading: { evCount: 2 }, fresh: "live", level: "available", score: 50 };
  assert.equal(isParkingOption(r, charging), true);
  const noCharger = { ...r, cp: { ...cp, facilities: [] } };
  assert.equal(matchesFilter(browse, noCharger), true);
  assert.equal(isParkingOption(noCharger, charging), false);
  const full = { ...r, reading: { evCount: 0 } };
  assert.equal(matchesFilter(browse, full), true);
  assert.equal(isParkingOption(full, charging), false);
  assert.equal(isParkingOption(full, browse), false);
});
