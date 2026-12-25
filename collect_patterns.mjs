// node collect_patterns.mjs [--dry]
// Scheduled twice an hour. Each site contributes at most one fresh observation
// per Hong Kong date and hour. On the second run we fill gaps in the first.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import * as C from "./core.js";
import { HISTORY, dayStatus, decodeDay, statusAt } from "./forecast.js";

const DIR = "data/patterns";
const dateOf = ms => new Date(ms).toISOString();

async function get(url, asText = false) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(90e3), redirect: "error", headers: { "User-Agent": "carparkhk-patterns" } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      if (asText) return { csv: await r.text(), modified: Date.parse(r.headers.get("last-modified")) };
      return await r.json();
    } catch (e) { if (i >= 3) throw e; await new Promise(r => setTimeout(r, 2000 * i)); }
  }
}

const fresh = (at, now) => Number.isFinite(at) && at <= now && now - at <= C.FRESH.live && C.sliceFor(at) === C.sliceFor(now);

// A live card can show the known bays. For history, an absent or unreadable
// sensor must not silently turn a partially observed section into a full one.
function completeSections(csv, index) {
  const rows = C.parseCSV(csv);
  const header = rows.findIndex(r => r.includes("ParkingSpaceId"));
  if (header < 0) return {};
  const keys = rows[header].map(s => s.trim());
  const id = keys.indexOf("ParkingSpaceId"), meter = keys.indexOf("ParkingMeterStatus"), occupancy = keys.indexOf("OccupancyStatus");
  const known = new Map();
  for (const row of rows.slice(header + 1)) {
    const bay = row[id]?.trim(), state = row[meter]?.trim();
    const valid = state === "NU" || (state === "N" && ["V", "O"].includes(row[occupancy]?.trim()));
    if (bay) known.set(bay, valid && !known.has(bay));
  }
  return Object.fromEntries(Object.entries(index).filter(([, bays]) => bays.every(bay => known.get(bay))));
}

export function sampleFeeds(now, vacancy, meters, index) {
  const samples = new Map();
  const rows = Array.isArray(vacancy?.results) ? vacancy.results : [];
  const safe = rows.filter(r => {
    const id = String(r?.park_Id ?? r?.parkId ?? "").trim();
    return /^[A-Za-z0-9_-]+$/.test(id) && !(id in Object.prototype);
  });
  for (const [id, byType] of Object.entries(C.normalizeVacancy(safe))) {
    const r = byType.privateCar;
    if (fresh(r?.updatedAt, now) && r.hasSpace != null) samples.set(id, r);
  }
  // A bay's OccupancyDateChanged is the last transition, not a timestamp
  // for the CSV. A repeated download is not evidence of a new observation.
  if (index && fresh(meters?.modified, now)) {
    const complete = completeSections(meters.csv, index);
    for (const [id, byType] of Object.entries(C.meterReadings(meters.csv, complete, meters.modified))) {
      const r = byType.privateCar;
      if (id.startsWith("meter:") && r?.hasSpace != null) samples.set(id, r);
    }
  }
  return samples;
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

// Only actual dated observations advance the archive clock. Status reports,
// old rolling averages and changes to the index are not evidence of a sample.
function latestObservation(now) {
  let latest = 0;
  for (const file of readdirSync(DIR)) {
    if (!/^[0-2]-\d{2}\.json$/.test(file)) continue;
    const slice = readFile(DIR + "/" + file);
    if (slice?.version !== 2 || !slice.days?.length) continue;
    const at = Date.parse(slice.at);
    if (at > latest && at <= now && slice.days.at(-1).date === C.hkDate(at)) latest = at;
  }
  return latest;
}

export function collectionReport(now, day, samples, added, latest, event, run) {
  if (day === "calendar") throw new Error("Missing holiday calendar for " + C.hkDate(now));
  if (!samples.size) throw new Error("No fresh same-hour readings from either parking feed.");
  const stale = !latest || now - latest > 72 * 3600e3;
  if (stale && day !== "holiday") throw new Error("No dated observations in 72 hours. Check the collector and feeds.");
  const meters = [...samples.keys()].filter(id => id.startsWith("meter:")).length;
  return {
    checkedAt: dateOf(now), hkDate: C.hkDate(now), day,
    trigger: ["push", "workflow_dispatch", "schedule"].includes(event) ? event : "local",
    run: /^\d+$/.test(run) ? Number(run) : null,
    carParks: samples.size - meters, meterZones: meters, added,
    latestObservation: latest ? dateOf(latest) : null, stale,
  };
}

// Keep the first scheduled check each hour even on holidays. Suppress extra
// Pages builds when the second pass has no new observations.
export function publishReport(report, previous) {
  return report.added > 0 || report.trigger !== "schedule" || previous?.trigger !== "schedule" ||
    !!report.carParks !== !!previous.carParks || !!report.meterZones !== !!previous.meterZones ||
    previous.checkedAt?.slice(0, 13) !== report.checkedAt.slice(0, 13);
}

async function collect(dry) {
  const cal = readFile("data/holidays.json");
  const holidays = new Set(cal?.dates);
  const meters = readFile("data/meter_zones.json")?.index;
  const [vacancy, occupancy] = await Promise.all([
    get("https://api.data.gov.hk/v1/carpark-info-vacancy?data=vacancy").catch(e => console.error("vacancy feed failed:", e.message)),
    get("https://resource.data.one.gov.hk/td/psiparkingspaces/occupancystatus/occupancystatus.csv", true)
      .catch(e => console.error("meter occupancy failed:", e.message)),
  ]);
  const now = Date.now(), name = C.sliceFor(now);
  const idxPath = DIR + "/index.json", path = DIR + "/" + name + ".json";
  const index = readFile(idxPath);
  if (!index) throw new Error("Missing pattern index. Restore it before collecting.");
  const sample = sampleFeeds(now, vacancy, occupancy, meters);
  const day = dayStatus(C.hkDate(now), holidays);
  const prev = readFile(path);
  if (day === "holiday") checkArchive(index, prev, name, now);
  const update = foldHistory(index, prev, sample, now, holidays);
  const report = collectionReport(now, day, sample, update?.added ?? 0, update ? now : latestObservation(now),
    process.env.GITHUB_EVENT_NAME, process.env.GITHUB_RUN_NUMBER);
  console.log(JSON.stringify(report));
  if (!report.carParks) console.warn("::warning::No fresh car park readings. Check the vacancy feed.");
  if (!report.meterZones) console.warn("::warning::No fresh meter zones. Check the meter feed and zone index.");
  if (report.stale) console.warn("::warning::History is over 72 hours old or missing. Public holiday, no regular observations expected today.");
  if (dry) return;
  if (update) {
    if (update.index !== index) writeFileSync(idxPath, JSON.stringify(update.index) + "\n");
    writeFileSync(path, JSON.stringify(update.slice) + "\n");
  }
  const status = DIR + "/status.json";
  if (process.env.GITHUB_ACTIONS === "true" && publishReport(report, readFile(status))) {
    writeFileSync(status, JSON.stringify(report) + "\n");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await collect(process.argv.includes("--dry"));
}
