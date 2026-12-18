import { hkDate, hourlyEquivalent, hourlyRateAt, isOpenAt, isPublicHoliday, matchesFilter, parseHKTime, stayCost } from "./core.js";

const MINUTE = 60_000;
const MAX_STAY = 7 * 24 * 60;
const HK_OFFSET = 8 * 60 * MINUTE;

// HTML datetime-local fields are wall times. Use Hong Kong time even if the
// phone is set to another zone, and reject dates that roll over when parsed.
export function hkDateTimeInput(ms) {
  return new Date(ms + HK_OFFSET).toISOString().slice(0, 16);
}

function parseInput(value) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value ?? "")) return null;
  const ms = parseHKTime(value);
  return Number.isFinite(ms) && hkDateTimeInput(ms) === value ? ms : null;
}

export function parseTrip(arrivalInput, departureInput, now) {
  const arrival = parseInput(arrivalInput), departure = parseInput(departureInput);
  if (arrival == null || departure == null) return { error: "invalid" };
  if (arrival < Math.floor(now / MINUTE) * MINUTE) return { error: "past" };
  const minutes = (departure - arrival) / MINUTE;
  if (minutes <= 0) return { error: "order" };
  if (minutes > MAX_STAY) return { error: "length" };
  return { arrival, departure };
}

export function activeTrip(saved, now) {
  const { arrival, departure } = saved || {};
  if (!Number.isFinite(arrival) || !Number.isFinite(departure) || departure <= now ||
      Math.abs(arrival) > 8e15 || Math.abs(departure) > 8e15 || departure <= arrival ||
      departure - arrival > MAX_STAY * MINUTE) return null;
  return { arrival, departure };
}

const quoteCache = new WeakMap();
export function stayQuote(cp, trip, holidays) {
  const { arrival, departure } = trip;
  const cached = quoteCache.get(cp);
  if (cached?.arrival === arrival && cached.departure === departure && cached.holidays === holidays) return cached.quote;
  const minutes = (departure - arrival) / MINUTE;
  const base = stayCost(cp, arrival, minutes, holidays);
  const holidayAt = (ms) => isPublicHoliday(ms, holidays);
  const yearKnown = (ms) => {
    const year = hkDate(ms).slice(0, 4);
    return !!holidays && [...holidays].some(date => date.startsWith(year + "-"));
  };
  const quote = {
    base, minutes,
    arrivalOpen: isOpenAt(cp, arrival, holidayAt(arrival)),
    exitOpen: isOpenAt(cp, departure, holidayAt(departure)),
    holidayCalendarKnown: yearKnown(arrival) && yearKnown(departure),
  };
  quoteCache.set(cp, { arrival, departure, holidays, quote });
  return quote;
}

export function plannedQuotes(ranked, trip, { filter, holidays }) {
  if (filter.vehicleType !== "privateCar") return [];
  const holiday = isPublicHoliday(trip.arrival, holidays);
  return ranked.flatMap(row => {
    const { cp } = row;
    if (row.fit.kind === "doesNotFit" || row.supports === false ||
        (filter.requiresListedCharger && !cp.facilities.includes("evCharger"))) return [];
    const quote = stayQuote(cp, trip, holidays);
    if (quote.arrivalOpen === false || (filter.openNow && quote.arrivalOpen !== true)) return [];
    const rate = hourlyRateAt(cp.fees?.privateCar, trip.arrival, holiday);
    const estimatedRate = rate ? hourlyEquivalent(rate) : null;
    if (filter.maxHourlyRateHKD != null && estimatedRate == null) return [];
    if (!matchesFilter(filter, { ...row, isOpen: quote.arrivalOpen, estHourly: estimatedRate })) return [];
    return [{ row, quote }];
  }).sort((a, b) => {
    const price = item => item.quote.base && !item.quote.base.tooLong ? item.quote.base.total : Infinity;
    return (price(a) - price(b)) || ((a.row.dist ?? Infinity) - (b.row.dist ?? Infinity));
  });
}
