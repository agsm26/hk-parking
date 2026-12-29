// Arrival estimates describe past private-car reports. They never consume
// the current vacancy count or the undated rolling average in a v1 slice.
import { base64ToBytes, bytesToBase64, dayType, decodeSlice, hkDate, PATTERN, sliceFor } from "./core.js";

const DAY = 86400e3;
export const HISTORY = { minimum: 4, retain: 8, days: 56, recent: 14, horizon: 14 };

// An absent calendar (including a missing year) is not evidence of a normal day.
export function dayStatus(date, holidays) {
  if (!(holidays instanceof Set)) return "calendar";
  if (holidays.has(date)) return "holiday";
  const year = date.slice(0, 5);
  return [...holidays].some(d => typeof d === "string" && d.startsWith(year)) ? "normal" : "calendar";
}

// Four consecutive IDs per byte, least significant pair first. 0 = no
// observation, 1 = no space, 2 = space reported. IDs are append-only, so
// older (shorter) days have no observations for subsequently added IDs.
export const statusAt = (bytes, index) => (bytes[index >> 2] >> (2 * (index & 3))) & 3;

// Every row in a comparison reads the same files. Decode once per downloaded
// day and retain the result only as long as that response stays in memory.
const decoded = new WeakMap();
export function decodeDay(row, slice, size) {
  const ms = Date.parse(row?.date);
  if (!Number.isFinite(ms) || hkDate(ms) !== row.date || dayType(ms) !== Number(slice[0])) return null;
  if (!row.d || typeof row.d !== "string" || row.d.length > 4 * Math.ceil(size / 12)) return null;
  const cached = decoded.get(row);
  if (cached?.size === size && cached.d === row.d) return cached.bytes;
  const bytes = base64ToBytes(row.d);
  if (bytes.length > Math.ceil(size / 4) || bytesToBase64(bytes) !== row.d) return null;
  for (let i = 0; i < bytes.length * 4; i++) {
    const status = statusAt(bytes, i);
    if (status === 3 || (status && i >= size)) return null;
  }
  decoded.set(row, { d: row.d, size, bytes });
  return bytes;
}

// A slice's timestamp advances even if just one location reported. Once
// dated observations exist, check each location before showing its average.
export function recentPatterns(ids, slice, now) {
  const at = Date.parse(slice?.at);
  if (!Number.isFinite(at) || at > now || now - at > HISTORY.days * DAY) return {};
  const averages = decodeSlice(ids, slice.d);
  if (slice.version === 1) return averages;
  if (slice.version !== 2 || !Array.isArray(slice.days) || slice.days.length > HISTORY.retain) return {};
  const cutoff = hkDate(now - HISTORY.days * DAY);
  const days = new Map();
  for (const row of slice.days) {
    const bytes = decodeDay(row, slice.slice, ids.length);
    if (bytes && row.date >= cutoff && row.date <= hkDate(at)) days.set(row.date, bytes);
  }
  ids.forEach((id, index) => {
    let count = 0;
    for (const bytes of days.values()) if (statusAt(bytes, index)) count++;
    if (count < PATTERN.minSamples) delete averages[id];
  });
  return averages;
}

const indexes = new WeakMap();
function positionsFor(ids) {
  const saved = indexes.get(ids);
  if (saved?.size === ids.length) return saved;
  const positions = new Map();
  for (const [i, key] of ids.entries()) {
    if (typeof key !== "string" || !key || positions.has(key)) return null;
    positions.set(key, i);
  }
  indexes.set(ids, positions);
  return positions;
}

export function arrivalEstimate(id, { ids, slice, missing, arrival, now, holidays, vehicleType = "privateCar", altIds = [] }) {
  const source = id.startsWith("meter:") ? "meters" : "carparks";
  const unavailable = (kind, reason, samples = 0, latest = null) =>
    ({ kind, reason, source, samples, withSpaces: null, latest, confidence: null });
  const invalid = () => unavailable("insufficient", "invalid");
  if (vehicleType !== "privateCar") return unavailable("unsupported");
  if (![now, arrival].every(ms => Number.isFinite(ms) && Math.abs(ms) <= 8e15) ||
      arrival < now || arrival - now > HISTORY.horizon * DAY) {
    return unavailable("horizon");
  }
  const target = dayStatus(hkDate(arrival), holidays);
  if (target !== "normal") return unavailable(target);
  const index = Array.isArray(ids) && positionsFor(ids);
  if (!index) return invalid();
  if (missing) return unavailable("insufficient", "missing");
  if (slice?.slice !== sliceFor(arrival)) return invalid();
  const collected = Date.parse(slice.at);
  if (!Number.isFinite(collected) || collected > now || sliceFor(collected) !== slice.slice) return invalid();
  if (slice.version === 1) return unavailable("insufficient", "missing");
  if (slice.version !== 2 || !Array.isArray(slice.days) || slice.days.length > HISTORY.retain) return invalid();

  const positions = [id, ...(altIds ?? [])]
    .filter(key => index.has(key) && key.startsWith("meter:") === (source === "meters"))
    .map(key => index.get(key));
  const today = hkDate(now);
  let samples = 0, withSpaces = 0, latest = null, previous = "";
  for (const row of slice.days) {
    const bytes = decodeDay(row, slice.slice, ids.length);
    if (!bytes || row.date <= previous || row.date > hkDate(collected)) return invalid();
    previous = row.date;
    if (row.date >= today || dayStatus(row.date, holidays) !== "normal") continue;
    // Merged government listings represent one car park. Conflicting
    // reports on a date cannot establish whether there were spaces.
    const statuses = new Set(positions.map(i => statusAt(bytes, i)).filter(Boolean));
    if (statuses.size !== 1) continue;
    latest = row.date;
    if (Date.parse(today) - Date.parse(latest) > HISTORY.days * DAY) continue;
    samples++;
    if (statuses.has(2)) withSpaces++;
  }
  // Progress counts only usable dates for this location. A full count alone
  // cannot override the freshness check or reveal a partial estimate.
  if (!latest) return unavailable("insufficient", "missing");
  if (now - collected > HISTORY.recent * DAY || Date.parse(today) - Date.parse(latest) > HISTORY.recent * DAY) {
    return unavailable("stale", "stale", samples, latest);
  }
  if (samples < HISTORY.minimum) return unavailable("insufficient", "partial", samples, latest);
  const fraction = withSpaces / samples;
  const kind = fraction >= 0.7 ? "usuallyFree" : fraction <= 0.3 ? "usuallyFull" : "mixed";
  return { kind, samples, withSpaces, latest, confidence: samples >= 8 ? "moderate" : "low", source };
}

export function arrivalProgress(result, lang) {
  const { samples, confidence, reason } = result;
  if (!confidence && !["missing", "partial", "stale"].includes(reason)) return "";
  if (samples > HISTORY.minimum) return lang === "en"
    ? `${samples} comparable days (minimum ${HISTORY.minimum})` : `${samples} 個同類日子（最少 ${HISTORY.minimum} 日）`;
  const count = `${samples}/${HISTORY.minimum}`;
  return lang === "en" ? `${count} comparable days` : `${count} 個同類日子`;
}

export function arrivalText(result, lang) {
  const { kind, samples, withSpaces, latest, confidence, source } = result;
  const en = lang === "en";
  switch (kind) {
    case "unsupported": return en ? "History covers private cars only." : "過往紀錄只涵蓋私家車。";
    case "holiday": return en ? "No estimate for public holidays." : "公眾假期暫無估算。";
    case "calendar": return en ? "Holiday calendar unavailable for this date." : "未有呢日嘅假期資料。";
    case "horizon": return en ? "Choose an arrival within the next 14 days." : "請選擇未來 14 日內嘅到達時間。";
    case "stale": return en ? `History too old. Last observed ${latest}.` : `紀錄已過時。最後紀錄 ${latest}。`;
    case "insufficient":
      if (result.reason === "invalid") return en ? "Could not verify the history for this hour." : "無法核實呢個時段嘅紀錄。";
      if (result.reason === "missing") return en ? "No matching past records here." : "呢度未有符合條件嘅過往紀錄。";
      return en ? `Last observed ${latest}.` : `最後紀錄 ${latest}。`;
  }
  const title = kind === "usuallyFree" ? (en ? "Usually has spaces" : "通常有位")
    : kind === "usuallyFull" ? (en ? "Usually full" : "通常爆滿") : (en ? "Mixed history" : "時有時冇");
  const feed = source === "meters" ? (en ? "Meter sensors" : "咪錶感應器") : (en ? "Car park feed" : "停車場資料");
  return en
    ? `${title} · Spaces reported on ${withSpaces} of ${samples} similar days at this hour. ${confidence === "moderate" ? "Moderate" : "Low"} confidence · ${feed} · Last observed ${latest}`
    : `${title} · ${samples} 個同類日子中有 ${withSpaces} 日喺呢個時段錄得空位。可信度${confidence === "moderate" ? "中等" : "低"} · ${feed} · 最後紀錄 ${latest}`;
}
