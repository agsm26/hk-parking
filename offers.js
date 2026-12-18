import { curatedIds, hkClock, hkDate, parseHKTime } from "./core.js";

const DAY_MS = 86400e3;
export const OFFER_RECHECK_DAYS = 90;

function isDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = parseHKTime(value);
  return date != null && hkDate(date) === value;
}

function offerSource(value) {
  try {
    const source = new URL(value);
    if (source.protocol === "https:" && !source.username && !source.password) return source.href;
  } catch { /* A record without a usable source is omitted. */ }
  return null;
}

function checkDay(rule, arrivalMs, day, holidays) {
  if (!rule) return true;
  const weekend = [0, 6].includes(hkClock(arrivalMs).weekday);
  const holiday = holidays?.has(day);
  if (weekend || holiday) return rule === "weekend-or-holiday";
  // The bundled calendar has finite year coverage. Without a relevant year
  // we cannot select a weekday offer or rule out a public holiday offer.
  if (!holidays || ![...holidays].some(date => typeof date === "string" && date.slice(0, 4) === day.slice(0, 4))) return null;
  return rule === "weekday-except-holiday";
}

function presentationStatus(offer, arrivalMs, departureMs, now, checkedOn, holidays) {
  const day = hkDate(arrivalMs);
  if ((offer.validFrom && day < offer.validFrom) || (offer.validThrough && hkDate(departureMs) > offer.validThrough)) {
    return "outside-window";
  }
  if (offer.sameDay && day !== hkDate(departureMs)) return "outside-window";
  const matchingDay = checkDay(offer.dayType, arrivalMs, day, holidays);
  if (matchingDay === false) return "outside-window";
  const checked = parseHKTime(checkedOn);
  if (matchingDay == null || now < checked || Math.max(now, departureMs) - checked >= OFFER_RECHECK_DAYS * DAY_MS) {
    return "check-current-terms";
  }
  return "possible";
}

/** Terms are informational. A receipt's eligibility and the billing treatment
 * of free minutes must be checked with the operator. Discounts never change
 * the app's standard tariff estimate or ranking. */
export function parkingOffers(cp, curatedDoc, arrivalMs, departureMs, now, holidays = null) {
  if (!cp?.id || cp.kind === "onStreetMeter" || !Array.isArray(curatedDoc?.entries) ||
      ![arrivalMs, departureMs, now].every(ms => Number.isFinite(ms) && Number.isFinite(+new Date(ms + DAY_MS))) ||
      departureMs <= arrivalMs) return [];
  const ids = [cp.id, ...(cp.altIds || [])];
  const entry = ids.map(id => curatedDoc.entries.find(item => curatedIds(item).includes(id) && Array.isArray(item.parkingOffers))).find(Boolean);
  if (!entry || !isDate(entry.checkedOn)) return [];
  const sourceURL = offerSource(entry.sourceURL);
  if (!sourceURL) return [];
  return entry.parkingOffers.flatMap(offer => {
    if (!offer?.title?.en || !offer?.terms?.en || !Number.isInteger(offer.freeMinutes) || offer.freeMinutes <= 0 ||
        (offer.minimumSpendHKD != null && (!Number.isFinite(offer.minimumSpendHKD) || offer.minimumSpendHKD < 0)) ||
        (offer.dayType && !["weekday-except-holiday", "weekend-or-holiday"].includes(offer.dayType)) ||
        (offer.validFrom && !isDate(offer.validFrom)) || (offer.validThrough && !isDate(offer.validThrough)) ||
        (offer.validFrom && offer.validThrough && offer.validThrough < offer.validFrom)) return [];
    return [{
      title: offer.title, terms: offer.terms, freeMinutes: offer.freeMinutes,
      minimumSpendHKD: offer.minimumSpendHKD ?? null, validThrough: offer.validThrough ?? null,
      sourceURL, checkedOn: entry.checkedOn,
      status: presentationStatus(offer, arrivalMs, departureMs, now, entry.checkedOn, holidays),
    }];
  });
}
