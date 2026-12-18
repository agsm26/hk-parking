import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_FILTER, feeSchedule, makeWindow, parseHKTime } from "../core.js";
import { activeTrip, hkDateTimeInput, parseTrip, plannedQuotes, stayQuote } from "../trip.js";

const tonight = parseHKTime("2026-12-18T16:30");
const calendar = new Set(["2026-12-25"]);
const park = (id, charges, options = {}) => ({
  id, kind: "offStreet", openingStatus: "open", openingHours: [], facilities: [], height: { metres: 2.0 },
  sources: ["transportDepartmentOneStop"], fees: { privateCar: feeSchedule({ hourlyCharges: charges }) },
  ...options,
});

test("trip input uses Hong Kong wall time and rejects invalid and reversed dates", () => {
  const plan = parseTrip("2026-12-18T23:45", "2026-12-19T02:10", tonight);
  assert.equal(new Date(plan.arrival).toISOString(), "2026-12-18T15:45:00.000Z");
  assert.equal(hkDateTimeInput(plan.departure), "2026-12-19T02:10");
  assert.deepEqual(activeTrip(plan, tonight), plan);
  assert.equal(activeTrip(plan, plan.departure), null);
  assert.equal(activeTrip({ ...plan, departure: Number.MAX_VALUE }, tonight), null);
  assert.equal(parseTrip("2027-02-29T12:00", "2027-03-01T14:00", tonight).error, "invalid");
  assert.equal(parseTrip("2026-12-18T24:00", "2026-12-19T14:00", tonight).error, "invalid");
  assert.equal(parseTrip("2026-12-18T20:00", "2026-12-18T19:00", tonight).error, "order");
  assert.equal(parseTrip("2026-12-18T12:00", "2026-12-18T19:00", tonight).error, "past");
  assert.equal(parseTrip("2026-12-18T20:00", "2026-12-26T20:00", tonight).error, "length");
});

test("quote applies the tariff at planned times, including public holidays and partial units", () => {
  const cp = park("day-night", [
    { price: 15, type: "half-hour", periodStart: "08:00", periodEnd: "20:00" },
    { price: 6, type: "half-hour", periodStart: "20:00", periodEnd: "08:00" },
    { price: 19, type: "half-hour", weekdays: ["PH"] },
  ]);
  const duration = parseTrip("2026-12-18T19:30", "2026-12-18T20:35", tonight);
  assert.equal(stayQuote(cp, duration, calendar).base.total, 27);
  const holiday = parseTrip("2026-12-25T19:30", "2026-12-25T20:35", tonight);
  assert.equal(stayQuote(cp, holiday, calendar).base.total, 57);
  assert.equal(stayQuote(cp, holiday, null).holidayCalendarKnown, false);
});

test("comparison orders standard estimates without requiring today's lot to have space", () => {
  const trip = parseTrip("2026-12-18T18:00", "2026-12-18T20:20", tonight);
  const hourly = price => [{ price, type: "hourly" }];
  const order = [
    park("missing", []), park("expensive", hourly(25)),
    park("affordable", hourly(12)),
    park("not-open", hourly(8), { openingHours: [makeWindow(null, 0, 600)] }),
  ];
  const ranked = order.map(cp => ({
    id: cp.id, cp, fit: { kind: "fits" }, supports: true, dist: 100, fresh: "live", level: "full",
    reading: { count: 0 }, rec: { vac: {} },
  }));
  const filter = DEFAULT_FILTER();
  const quotes = plannedQuotes(ranked, trip, { filter, holidays: calendar });
  assert.deepEqual(quotes.map(({ row }) => row.id), ["affordable", "expensive", "missing"]);
  assert.deepEqual(quotes.map(({ quote }) => quote.base?.total ?? null), [36, 75, null]);
  assert.deepEqual(plannedQuotes(ranked, trip, { filter: { ...filter, availableNow: true }, holidays: calendar }), []);
  const withinBudget = plannedQuotes(ranked, trip, { filter: { ...filter, maxHourlyRateHKD: 15 }, holidays: calendar });
  assert.deepEqual(withinBudget.map(({ row }) => row.id), ["affordable"]);
});
