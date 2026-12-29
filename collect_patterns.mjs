// node collect_patterns.mjs [--dry]
// Scheduled twice an hour. Each site contributes at most one fresh observation
// per Hong Kong date and hour. On the second run we fill gaps in the first.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import * as C from "./core.js";
import { HISTORY, dayStatus, decodeDay, statusAt } from "./forecast.js";

const DIR = "data/patterns";
const dateOf = ms => new Date(ms).toISOString();
const HOUR = 3600e3;
const FEEDS = {
  carParks: "https://api.data.gov.hk/v1/carpark-info-vacancy?data=vacancy",
  meterZones: "https://resource.data.one.gov.hk/td/psiparkingspaces/occupancystatus/occupancystatus.csv",
};

function timestampReason(at, now, received = now) {
  if (at == null) return "missing_timestamp";
  if (!Number.isFinite(at)) return "invalid_timestamp";
  if (at > now || at > received) return "future";
  if (now - at > C.FRESH.live) return "stale";
  return C.sliceFor(at) === C.sliceFor(now) ? "ok" : "previous_hour";
}
const fresh = (at, now) => timestampReason(at, now) === "ok";

// A live card can show the known bays. For history, an absent or unreadable
// sensor must not silently turn a partially observed section into a full one.
function completeSections(csv, index) {
  const rows = C.parseCSV(csv);
  const header = rows.findIndex(r => r.includes("ParkingSpaceId"));
  if (header < 0) return null;
  const keys = rows[header].map(s => s.trim());
  const id = keys.indexOf("ParkingSpaceId"), meter = keys.indexOf("ParkingMeterStatus"), occupancy = keys.indexOf("OccupancyStatus");
  if (meter < 0 || occupancy < 0) return null;
  const known = new Map();
  for (const row of rows.slice(header + 1)) {
    const bay = row[id]?.trim(), state = row[meter]?.trim();
    const valid = state === "NU" || (state === "N" && ["V", "O"].includes(row[occupancy]?.trim()));
    if (bay) known.set(bay, valid && !known.has(bay));
  }
  const complete = Object.fromEntries(Object.entries(index).filter(([, bays]) => bays.length && bays.every(bay => known.get(bay))));
  return { complete, validRows: [...known.values()].filter(Boolean).length, rows: known.size };
}

function carReadings(now, vacancy, samples, received) {
  if (!Array.isArray(vacancy?.results)) return { reason: "invalid_data" };
  if (!vacancy.results.length) return { reason: "empty" };
  const safe = vacancy.results.filter(r => {
    const id = String(r?.park_Id ?? r?.parkId ?? "").trim();
    return /^[A-Za-z0-9_-]+$/.test(id) && !(id in Object.prototype);
  });
  let validRows = 0, latest = null, accepted = null;
  for (const [id, byType] of Object.entries(C.normalizeVacancy(safe))) {
    const r = byType.privateCar;
    if (r?.hasSpace == null) continue;
    validRows++;
    if (Number.isFinite(r.updatedAt) && (latest == null || r.updatedAt > latest)) latest = r.updatedAt;
    if (timestampReason(r.updatedAt, now, received) !== "ok") continue;
    samples.set(id, r);
    if (accepted == null || r.updatedAt > accepted) accepted = r.updatedAt;
  }
  const at = accepted ?? latest;
  return { validRows, at, reason: !validRows ? "no_readings" : timestampReason(at, now, received) };
}

function meterReadings(now, meters, index, samples, received) {
  // A bay's OccupancyDateChanged is the last transition, not a timestamp
  // for the CSV. A repeated download is not evidence of a new observation.
  const at = meters?.modified;
  if (!index || !Object.keys(index).length) return { at, reason: "no_index" };
  if (!meters?.csv?.trim()) return { at, reason: "empty" };
  const sections = completeSections(meters.csv, index);
  if (!sections) return { at, reason: "invalid_data" };
  const { complete, validRows, rows } = sections;
  const counts = { at, validRows, completeZones: Object.keys(complete).length };
  if (!rows) return { ...counts, reason: "empty" };
  const reason = timestampReason(at, now, received);
  if (reason !== "ok") return { ...counts, reason };
  if (!counts.completeZones) return { ...counts, reason: "incomplete" };
  const before = samples.size;
  for (const [id, byType] of Object.entries(C.meterReadings(meters.csv, complete, at))) {
    const r = byType.privateCar;
    if (id.startsWith("meter:") && r?.hasSpace != null) samples.set(id, r);
  }
  return { ...counts, reason: samples.size > before ? "ok" : "no_active_bays" };
}

export function sampleFeeds(now, vacancy, meters, index) {
  const samples = new Map();
  carReadings(now, vacancy, samples);
  meterReadings(now, meters, index, samples);
  return samples;
}

// A transport error and a 200 with an unusable timestamp share the same
// three-attempt cap. Keep only diagnostic counts/times, never response bodies
// or arbitrary exception messages, in public logs and status.json.
async function fetchFeed(name, fetcher, clock) {
  const start = clock();
  let data, error, httpStatus = null;
  try {
    const r = await fetcher(FEEDS[name], {
      signal: AbortSignal.timeout(30e3), redirect: "error", cache: "no-cache",
      headers: { "User-Agent": "carparkhk-patterns" },
    });
    httpStatus = r.status;
    if (!r.ok) error = "http_error";
    else if (name === "meterZones") {
      const header = r.headers.get("last-modified")?.trim();
      data = { csv: await r.text(), modified: header ? Date.parse(header) : null };
    } else data = await r.json();
  } catch (e) {
    error = e.name === "TimeoutError" || e.name === "AbortError" ? "timeout" :
      e.name === "SyntaxError" ? "invalid_data" : "network_error";
  }
  const received = clock();
  return { data, error, httpStatus, received, elapsed: Math.max(0, received - start) };
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function fetchSamples(index, { fetcher = fetch, clock = Date.now, wait = pause } = {}) {
  const names = Object.keys(FEEDS);
  const state = Object.fromEntries(names.map(name => [name, { attempts: 0, durationMs: 0 }]));
  let pending = names;
  while (pending.length) {
    await Promise.all(pending.map(async name => {
      const s = state[name];
      s.response = await fetchFeed(name, fetcher, clock);
      s.attempts++;
      s.durationMs += s.response.elapsed;
    }));
    // Recheck BOTH feeds against one final timestamp after each wait. A
    // previously good reading may now be stale or belong to the prior hour.
    const now = clock(), samples = new Map(), feeds = {};
    pending = [];
    for (const name of names) {
      const s = state[name], before = samples.size;
      const { data, error, httpStatus, received } = s.response;
      const { at, reason, ...counts } = error ? { reason: error }
        : name === "carParks" ? carReadings(now, data, samples, received) : meterReadings(now, data, index, samples, received);
      const age = time => Number.isFinite(at) ? Math.floor((time - at) / 1000) : null;
      feeds[name] = {
        reason, firstReason: s.firstReason, attempts: s.attempts, durationMs: s.durationMs, httpStatus,
        receivedAt: dateOf(received), sourceAt: Number.isFinite(at) ? dateOf(at) : null,
        ageAtReceiptSeconds: age(received), ageSeconds: age(now), ...counts, eligible: samples.size - before,
      };
      if (reason !== "ok" && reason !== "no_index" && s.attempts < 3) {
        s.firstReason ??= reason;
        pending.push(name);
      }
    }
    if (!pending.length) return { now, samples, feeds };
    await wait(5000 * Math.max(...pending.map(name => state[name].attempts)));
  }
}

function readFile(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

// Never silently reset the id list or replace an unreadable historical slice.
function checkArchive(index, prev, name, now) {
  const { ids, slices } = index;
  if (index.version !== 1 || !Array.isArray(ids) || index.count !== ids.length ||
      new Set(ids).size !== ids.length || ids.some(id => typeof id !== "string" || !id || id in Object.prototype) ||
      !Array.isArray(slices) || slices.includes(name) !== !!prev) throw new Error("Invalid pattern index or missing slice");
  if (!prev) return;
  const at = Date.parse(prev.at);
  const bytes = C.base64ToBytes(prev.d);
  if (![1, 2].includes(prev.version) || prev.slice !== name || !Number.isFinite(at) ||
      at > now || C.sliceFor(at) !== name || !bytes.length || bytes.length % 3 || bytes.length > ids.length * 3 ||
      C.bytesToBase64(bytes) !== prev.d || Object.keys(C.decodeSlice(ids, prev.d)).length !== prev.places) {
    throw new Error("Invalid pattern slice " + name);
  }
  if (prev.version === 1) return;
  if (!Array.isArray(prev.days) || !prev.days.length || prev.days.length > HISTORY.retain) throw new Error("Invalid dated history");
  let last = "";
  for (const row of prev.days) {
    if (!decodeDay(row, name, ids.length) || row.date <= last || row.date > C.hkDate(at)) throw new Error("Invalid dated observation");
    last = row.date;
  }
}

export function foldHistory(index, prev, samples, now, holidays) {
  const date = C.hkDate(now), name = C.sliceFor(now);
  if (!samples.size || dayStatus(date, holidays) !== "normal") return null;
  checkArchive(index, prev, name, now);
  const ids = index.ids.slice(), known = new Set(ids);
  for (const id of [...samples.keys()].sort()) if (!known.has(id)) ids.push(id);
  const days = prev?.version === 2 ? prev.days.slice() : [];
  const daily = new Uint8Array(Math.ceil(ids.length / 4));
  if (days.at(-1)?.date === date) daily.set(C.base64ToBytes(days.pop().d));
  const next = prev ? C.decodeSlice(index.ids, prev.d) : {};
  let added = 0;
  ids.forEach((id, i) => {
    const r = samples.get(id);
    if (!fresh(r?.updatedAt, now) || r.hasSpace == null || statusAt(daily, i)) return;
    next[id] = C.foldSample(next[id], r.count, r.hasSpace);
    daily[i >> 2] |= (r.hasSpace ? 2 : 1) << (2 * (i & 3));
    added++;
  });
  if (!added) return null;
  days.push({ date, d: C.bytesToBase64(daily) });
  const slices = prev ? index.slices : [...index.slices, name].sort();
  const at = dateOf(now);
  return {
    added,
    index: !prev || ids.length !== index.ids.length ? { version: 1, updatedAt: at, count: ids.length, slices, ids } : index,
    slice: { version: 2, at, slice: name, places: Object.keys(next).length, d: C.encodeSlice(ids, next), days: days.slice(-HISTORY.retain) },
  };
}

// Count the current HK hour and the preceding 23. A slice represents exactly
// one hour of the day, so only its latest date can fall in this window. Count
// both free and full readings, never undated averages or empty rows.
export function archiveSummary(now, index, getSlice) {
  const first = Math.floor(now / HOUR) - 23;
  const all = new Set(), carParks = new Set(), meterZones = new Set();
  let latest = 0;
  for (const name of index.slices) {
    if (!/^[0-2]-\d{2}$/.test(name)) continue;
    const slice = getSlice(name);
    if (slice?.version !== 2 || slice.slice !== name || !Array.isArray(slice.days)) continue;
    const at = Date.parse(slice.at);
    if (!Number.isFinite(at) || at > now || C.sliceFor(at) !== name) continue;
    const row = slice.days.at(-1);
    if (row?.date !== C.hkDate(at)) continue;
    const bytes = decodeDay(row, name, index.ids.length);
    if (!bytes?.some(Boolean)) continue;
    latest = Math.max(latest, at);
    const hour = Math.floor(at / HOUR);
    if (hour < first) continue;
    all.add(hour);
    for (let i = 0; i < index.ids.length; i++) {
      if (statusAt(bytes, i)) (index.ids[i].startsWith("meter:") ? meterZones : carParks).add(hour);
      if (carParks.has(hour) && meterZones.has(hour)) break;
    }
  }
  return { latest, hoursLast24: all.size, carParks: carParks.size, meterZones: meterZones.size };
}

export function collectionReport(now, day, samples, added, latest, event, run, previous) {
  if (day === "calendar") throw new Error("Missing holiday calendar for " + C.hkDate(now));
  if (!samples.size) throw new Error("No fresh same-hour readings from either parking feed.");
  const stale = !latest || now - latest > 72 * 3600e3;
  if (stale && day !== "holiday") throw new Error("No dated observations in 72 hours. Check the collector and feeds.");
  const meters = [...samples.keys()].filter(id => id.startsWith("meter:")).length;
  // Older status files have only trigger and checkedAt. A release push or
  // manual check cannot confirm a scheduled run.
  const scheduled = event === "schedule" ? now : Date.parse(
    previous?.trigger === "schedule" ? previous.checkedAt : previous?.lastScheduledAt);
  return {
    checkedAt: dateOf(now), hkDate: C.hkDate(now), day,
    trigger: ["push", "workflow_dispatch", "schedule"].includes(event) ? event : "local",
    run: /^\d+$/.test(run) ? Number(run) : null,
    lastScheduledAt: Number.isFinite(scheduled) && scheduled <= now ? dateOf(scheduled) : null,
    carParks: samples.size - meters, meterZones: meters, added,
    latestObservation: latest ? dateOf(latest) : null, stale,
  };
}

// Keep the first scheduled check each hour even on holidays. Suppress extra
// Pages builds when the second pass has no new observations.
export function publishReport(report, previous) {
  return report.added > 0 || report.trigger !== "schedule" || previous?.trigger !== "schedule" ||
    !!report.carParks !== !!previous.carParks || !!report.meterZones !== !!previous.meterZones ||
    report.feeds?.carParks?.reason !== previous.feeds?.carParks?.reason ||
    report.feeds?.meterZones?.reason !== previous.feeds?.meterZones?.reason ||
    previous.checkedAt?.slice(0, 13) !== report.checkedAt.slice(0, 13);
}

export async function collect(dry, { read = readFile, write = writeFileSync, env = process.env, log = console, ...network } = {}) {
  const cal = read("data/holidays.json");
  const holidays = new Set(Array.isArray(cal?.dates) ? cal.dates : []);
  const idxPath = DIR + "/index.json", status = DIR + "/status.json";
  const index = read(idxPath);
  if (!index) throw new Error("Missing pattern index. Restore it before collecting.");
  const previous = read(status);
  const { now, samples, feeds } = await fetchSamples(read("data/meter_zones.json")?.index, network);
  if (!samples.size) {
    log.error(JSON.stringify({ checkedAt: dateOf(now), feeds }));
    throw new Error("No fresh same-hour readings from either parking feed.");
  }
  const name = C.sliceFor(now), path = DIR + "/" + name + ".json";
  const day = dayStatus(C.hkDate(now), holidays);
  const prev = read(path);
  if (day === "holiday") checkArchive(index, prev, name, now);
  const update = foldHistory(index, prev, samples, now, holidays);
  // Include this run in the summary before writing anything, even in --dry.
  const summary = archiveSummary(now, update?.index ?? index, key =>
    key === name ? update?.slice ?? prev : read(DIR + "/" + key + ".json"));
  const report = collectionReport(now, day, samples, update?.added ?? 0, summary.latest,
    env.GITHUB_EVENT_NAME, env.GITHUB_RUN_NUMBER, previous);
  report.hoursLast24 = summary.hoursLast24;
  report.feeds = feeds;
  for (const [key, feed] of Object.entries(feeds)) {
    feed.hoursLast24 = summary[key];
    if (!feed.eligible) log.warn(`::warning::No fresh readings for ${key} (${feed.reason}).`);
  }
  log.log(JSON.stringify(report));
  if (report.stale) log.warn("::warning::History is over 72 hours old or missing. Public holiday, no regular observations expected today.");
  if (dry) return report;
  if (update) {
    if (update.index !== index) write(idxPath, JSON.stringify(update.index) + "\n");
    write(path, JSON.stringify(update.slice) + "\n");
  }
  if (env.GITHUB_ACTIONS === "true" && publishReport(report, previous)) {
    write(status, JSON.stringify(report) + "\n");
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await collect(process.argv.includes("--dry"));
}
