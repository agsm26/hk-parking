import { test } from "node:test";
import assert from "node:assert/strict";
import { feeSchedule, meterZones, parkingBill, parseHKTime, stayCost } from "../core.js";

const minute = 60_000;
const start = parseHKTime("2026-10-05 10:07:16");
const park = (hourlyCharges, dayNightParks = []) => ({
  fees: { privateCar: feeSchedule({ hourlyCharges, dayNightParks }) },
});
const assertNoNext = bill => {
  assert.equal(bill.nextAt, null);
  assert.equal(bill.nextTotal, null);
};

test("running bills advance exactly when a new unit starts and keep the entry seconds", () => {
  const cp = park([{ price: 25 }]);
  const boundary = start + 60 * minute;
  for (const now of [start, boundary - 1]) {
    const bill = parkingBill(cp, start, now);
    assert.equal(bill.total, 25);
    assert.equal(bill.estimate, false);
    assert.equal(bill.nextAt, boundary);
    assert.equal(bill.nextTotal, 50);
  }
  assert.equal(parkingBill(cp, start, boundary).total, 50);
  assert.equal(stayCost(cp, start, 60).total, 25, "a fixed stay can end at the boundary");
});

test("a minimum covers several units and the next charge uses the new tier", () => {
  const cp = park([{ type: "half-hourly", price: 12, usageMinimum: 1,
    usageThresholds: [{ hours: 1, price: 5 }] }]);
  const first = parkingBill(cp, start, start);
  assert.equal(first.total, 10);
  assert.equal(first.nextAt, start + 60 * minute);
  assert.equal(first.nextTotal, 22);
  const second = parkingBill(cp, start, first.nextAt);
  assert.equal(second.total, first.nextTotal);
  assert.equal(second.nextAt, first.nextAt + 30 * minute);
  const rounded = parkingBill(park([{ price: 10, usageMinimum: 1.5 }]), start, start);
  assert.equal(rounded.total, 20);
  assert.equal(rounded.nextAt, start + 120 * minute);
});

test("a new billing unit follows Hong Kong time and holiday rules across midnight", () => {
  const cp = park([{ price: 18 }, { price: 28, weekdays: ["PH"] }]);
  const entry = parseHKTime("2026-09-30 23:42:00");
  const holidays = new Set(["2026-10-01"]);
  const bill = parkingBill(cp, entry, entry + 32 * minute, holidays);
  assert.equal(bill.total, 18);
  assert.equal(bill.nextAt, entry + 60 * minute);
  assert.equal(bill.nextTotal, 46);
});

const streetMeter = (code, unit = 15) => meterZones(
  "ParkingSpaceId,Street,Latitude,Longitude,VehicleType,LPP,OperatingPeriod,TimeUnit,PaymentUnit\n" +
  `10006A,TEST ROAD,22.325,114.21675,A,120,${code},${unit},4\n`
).zones[0];

test("the published meter payment unit determines the increment and missing hours cannot start a countdown", () => {
  const cp = streetMeter("H", 30);
  const bill = parkingBill(cp, start, start);
  assert.equal(bill.total, 4);
  assert.equal(bill.nextAt, start + 30 * minute);
  assert.equal(bill.nextTotal, 8);
  assert.equal(parkingBill(streetMeter(""), start, start), null);
  assert.equal(stayCost(streetMeter(""), start, 60), null);
  assert.deepEqual(stayCost(streetMeter(""), start, 150),
    { total: null, estimate: true, flat: null, tooLong: true, maxStay: 120 });
});

test("a meter with a Sunday restriction never gets a free Sunday quote", () => {
  const meter = streetMeter("P");
  const lateSaturday = parseHKTime("2026-10-03 23:00:00");
  const sunday = parseHKTime("2026-10-04 10:00:00");
  assert.equal(stayCost(meter, lateSaturday, 60)?.total, 0);
  assert.equal(stayCost(meter, lateSaturday, 61), null);
  assert.equal(stayCost(meter, sunday, 30), null);
  assert.equal(parkingBill(meter, sunday, sunday), null);
});

test("opening a meter after a free overnight period uses clock time, not the entry seconds", () => {
  const cp = streetMeter("H"), opens = parseHKTime("2026-10-05 08:00:00");
  for (const entry of [parseHKTime("2026-10-04 21:14:36"), opens - 44_317]) {
    assert.equal(parkingBill(cp, entry, opens - 1).total, 0);
    const bill = parkingBill(cp, entry, opens);
    assert.equal(bill.total, 4);
    assert.equal(bill.nextAt, opens + 15 * minute);
    assert.equal(parkingBill(cp, entry, bill.nextAt - 1).total, 4);
    assert.equal(parkingBill(cp, entry, bill.nextAt).total, 8);
  }
  assert.equal(stayCost(cp, opens - 44_317, 1).total, 4);
  assert.equal(stayCost(cp, opens - minute, 1).total, 0);
});

test("meter holiday hours govern even on a weekday and in the original bundled format", () => {
  const ph = new Set(["2026-10-01"]), morning = parseHKTime("2026-10-01 09:59:59");
  for (const code of ["D", "Q", "A", "B"]) {
    const cp = streetMeter(code);
    const cached = structuredClone(cp);
    for (const h of cached.fees.privateCar.hourly) h.window.excludesPH = false;
    for (const park of [cp, cached]) {
      assert.equal(parkingBill(park, morning, morning).total, 4);
      assert.equal(parkingBill(park, morning, morning, ph).total, 0);
      const due = ["D", "Q"].includes(code) ? 4 : 0;
      assert.equal(parkingBill(park, morning, morning + 1000, ph).total, due);
      assert.equal(stayCost(park, morning, 1, ph).total, due);
    }
  }
});

test("a flat price or cap never displays a spurious hourly increase", () => {
  const flat = [{ price: 45, type: "day-park", periodStart: "08:00", periodEnd: "18:00" }];
  for (const rates of [[], [{ price: 20 }]]) {
    const bill = parkingBill(park(rates, flat), start, start + 150 * minute);
    assert.equal(bill.total, 45);
    assert.equal(bill.flat, "day");
    assertNoNext(bill);
  }
  const text = { fees: { privateCar: feeSchedule(null, "$20 per hour. Day max $60.") } };
  const capped = parkingBill(text, start, start + 140 * minute);
  assert.equal(capped.total, 60);
  assert.equal(capped.estimate, true);
  assertNoNext(capped);
  const night = park([{ price: 20, periodStart: "07:00", periodEnd: "20:00" }],
    [{ price: 80, type: "night-park", periodStart: "20:00", periodEnd: "07:00" }]);
  const evening = parseHKTime("2026-10-05 21:00:00");
  const nightBill = parkingBill(night, evening, evening);
  assert.equal(nightBill.total, 80);
  assertNoNext(nightBill);
});

test("meters count quarter hours and stop the countdown before overstay or free hours", () => {
  const cp = { ...park([{ price: 16, periodStart: "08:00", periodEnd: "20:00",
    remark: "Max stay 2 h" }]), sources: ["transportDepartmentMeters"] };
  const bill = parkingBill(cp, start, start);
  assert.equal(bill.total, 4);
  assert.equal(bill.nextAt, start + 15 * minute);
  assert.equal(bill.nextTotal, 8);
  assertNoNext(parkingBill(cp, start, start + 110 * minute));
  const expired = parkingBill(cp, start, start + 121 * minute);
  assert.equal(expired.tooLong, true);
  assertNoNext(expired);
  const evening = parseHKTime("2026-10-05 19:45:00");
  assertNoNext(parkingBill(cp, evening, evening));
  const afterHours = parkingBill(cp, evening, evening + 60 * minute);
  assert.equal(afterHours.total, 4);
  assertNoNext(afterHours);
});

test("missing rates and invalid timers cannot create a running charge", () => {
  const cp = park([{ price: 12, periodStart: "10:00", periodEnd: "11:00" }]);
  assertNoNext(parkingBill(cp, start, start));
  assert.equal(parkingBill(cp, start, start + 61 * minute), null);
  assert.equal(parkingBill(null, start, start), null);
  assert.equal(parkingBill(park([]), start, start), null);
  for (const since of [null, NaN, -Infinity, 0, start + 1]) {
    assert.equal(parkingBill(cp, since, start), null);
  }
});
