// app.js — the screen. Everything that decides is in core.js; this file fetches,
// stores and draws. Plain DOM, no framework, so it stays readable and small.
import * as C from "./core.js";
import { icon } from "./icons.js";
import { STATIONS, STATION_RADIUS_METRES, stationMatches, stationParking, stationPlace, stationWalk } from "./stations.js";
import * as Trip from "./trip.js";
import { parkingOffers } from "./offers.js";
import * as Forecast from "./forecast.js";

// Older workers may still serve the first V3 forecast module during this
// update. Suppress the hourly chart until its per-location check is available.
const { arrivalEstimate, arrivalText, dayStatus, HISTORY, recentPatterns = () => ({}) } = Forecast;

// ---------------------------------------------------------------- config ----
const FEEDS = {
  info: (lang) => `https://api.data.gov.hk/v1/carpark-info-vacancy?data=info&lang=${lang === "en" ? "en_US" : "zh_TW"}`,
  vacancy: "https://api.data.gov.hk/v1/carpark-info-vacancy?data=vacancy",
  meterInfo: "https://resource.data.one.gov.hk/td/psiparkingspaces/spaceinfo/parkingspaces.csv",
  meterOcc: "https://resource.data.one.gov.hk/td/psiparkingspaces/occupancystatus/occupancystatus.csv",
};
const REFRESH = { info: 6 * 3600e3, meters: 24 * 3600e3, metersSnapshot: 7 * 86400e3, vacancy: 60e3, meterVac: 120e3 };
const APP_VERSION = "2027-01-01b";                       // stamped by bump.py together with sw.js
const RELEASE = "V3.1";
const REPO_URL = "https://github.com/agsm26/hk-parking";  // issue reports go here
const FETCH_TIMEOUT = 8000;
// Map tiles: the Lands Department basemap through the CSDI portal (free, no
// key, Hong Kong only, labels in Chinese or English) with OpenStreetMap as the
// fallback if the government service is down.
const TILES = {
  gov: { base: "https://mapapi.geodata.gov.hk/gs/api/v1.0.0/xyz/basemap/wgs84/{z}/{x}/{y}.png", label: (lang) => `https://mapapi.geodata.gov.hk/gs/api/v1.0.0/xyz/label/hk/${lang === "en" ? "en" : "tc"}/wgs84/{z}/{x}/{y}.png`, attribution: '<a href="https://portal.csdi.gov.hk" target="_blank" rel="noopener">© Lands Department 地政總署</a>' },
  osm: { base: "https://tile.openstreetmap.org/{z}/{x}/{y}.png", attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors' },
};
let tileProvider = "gov";
const qs = new URLSearchParams(location.search);

// ------------------------------------------------------------- storage ----
const LS = {
  get(k, fb) { try { const v = localStorage.getItem("chk_" + k); return v == null ? fb : JSON.parse(v); } catch { return fb; } },
  set(k, v) { try { localStorage.setItem("chk_" + k, JSON.stringify(v)); return true; } catch { return false; } },
};
// IndexedDB holds the big feed payloads and the active parking photo.
const IDB = (() => {
  let dbp = null;
  const open = () => dbp ||= new Promise((res, rej) => {
    if (!("indexedDB" in self)) return rej(new Error("no idb"));
    const r = indexedDB.open("carparkhk", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  async function write(change) {
    try {
      const db = await open();
      await new Promise((resolve, reject) => {
        const t = db.transaction("kv", "readwrite");
        t.oncomplete = resolve;
        t.onerror = t.onabort = () => reject(t.error);
        change(t.objectStore("kv"));
      });
      return true;
    } catch { return false; }
  }
  return {
    async get(k) { try { const db = await open(); return await new Promise((res, rej) => { const t = db.transaction("kv").objectStore("kv").get(k); t.onsuccess = () => res(t.result); t.onerror = () => rej(t.error); }); } catch { return undefined; } },
    set: (k, v) => write(store => store.put(v, k)),
    removePhoto: startedAt => write(store => {
      const current = store.get("parkingPhoto");
      current.onsuccess = () => {
        if (current.result?.startedAt === startedAt) store.delete("parkingPhoto");
      };
    }),
    // Clearing feed data must leave a driver's parking photo intact.
    clear: () => write(store => ["info", "meters", "vac"].forEach(key => store.delete(key))),
  };
})();

// --------------------------------------------------------------- state ----
// During an update the service worker can hand out a fresh app.js with the
// previous core.js for one open. Never let a missing helper blank the screen.
const migrateFilter = C.migrateFilter || ((f) => f);
const S = {
  lang: qs.get("lang") || LS.get("lang", null) || (/^(zh|yue)/i.test(navigator.language) ? "tc" : "en"),
  tab: qs.get("tab") || "find",
  origin: LS.get("origin", { type: "current" }),            // {type:'current'} | {type:'place', place}
  filter: migrateFilter({ ...C.DEFAULT_FILTER(), ...LS.get("filter", {}) }),
  sort: LS.get("sort", "bestMatch"),
  stay: LS.get("stay", 120),                                 // minutes, for the Cheapest sort
  trip: LS.get("trip", null), tripLimit: 5,
  vehicles: LS.get("vehicles", []), activeVehicleId: LS.get("activeVehicleId", null),
  favs: LS.get("favs", []), recents: LS.get("recents", []), places: LS.get("places", []), searches: LS.get("searches", []),
  session: LS.get("session", null), lastSession: LS.get("lastSession", null), reports: LS.get("reports", []),
  alerts: LS.get("alerts", false), navApp: LS.get("navApp", "apple"),
  static: null,            // {osm, entrances, curated}
  feed: [],                // normalised one-stop car parks
  meters: { zones: [], index: {} },
  carparks: [],            // merged list
  vac: {}, infoAt: null, metersAt: null, directoryFallback: false,
  vacancyFeeds: {
    carparks: { readings: {}, at: null, state: "idle" },
    meters: { readings: {}, at: null, state: "idle" },
  },
  ranked: [], all: [], lastError: null, phase: "idle", busy: false,
  geo: { pos: null, status: "unknown", error: null },
  now: Date.now(), fixed: null,
  patterns: { ids: [], now: {}, later: [], key: null, at: null },
  errors: LS.get("errors", []), online: navigator.onLine !== false, onboarded: LS.get("onboarded", false), metersFromSnapshot: false,
  visits: LS.get("visits", {}),          // {carParkId: {n, lastAt}} — where you actually parked
  heading: LS.get("heading", null),      // {id, name, at} — set on Navigate, used by the arrival check
};
if (qs.get("lat") && qs.get("lng")) S.fixed = { lat: parseFloat(qs.get("lat")), lng: parseFloat(qs.get("lng")) };
// A district filter belongs to a district search (dropDistrictFilter); one left
// behind by an older version, while on your own location or another place, goes.
if (S.filter.districts?.length && !(S.origin.type === "place" && S.origin.place?.kind === "district")) { S.filter = { ...S.filter, districts: [] }; LS.set("filter", S.filter); }
const vehicle = () => S.vehicles.find(v => v.id === S.activeVehicleId) || S.vehicles[0] || null;
// Stay totals are worked out from private-car prices only; other vehicles keep the hourly rate.
const stayCosts = () => !!C.stayCost && !!C.STAY_CHOICES && (vehicle()?.type || "privateCar") === "privateCar";
const L_ = (en, tc) => C.pick(S.lang, en, tc);
const T_ = (lt) => C.t(S.lang, lt);
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const save = (k) => { LS.set(k, S[k]); if (!STORAGE_OK && !save.warned) { save.warned = true; toast(L_("Not saved: this browser blocks storage", "未能儲存：瀏覽器封鎖了儲存")); } };
let toastT;
function toast(msg) { const el = $("toast"); el.textContent = msg; el.classList.add("on"); clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove("on"), 2200); }
// Saving works only if this browser lets pages store data. Safari's "Block All
// Cookies" and some private modes refuse localStorage; iPhone also keeps
// separate storage for Safari and for the Home Screen app, so saves made in
// one do not appear in the other.
const STORAGE_OK = (() => { try { localStorage.setItem("chk__probe", "1"); const ok = localStorage.getItem("chk__probe") === "1"; localStorage.removeItem("chk__probe"); return ok; } catch { return false; } })();
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const IS_INSTALLED = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
function storageTip() {
  if (!STORAGE_OK) return `<div class="card" style="border-color:var(--warn,#b36b00)"><h2 style="margin:0 0 6px;font-size:16px">⚠️ ${esc(L_("This browser is not saving", "呢個瀏覽器唔會儲存"))}</h2><p class="note">${esc(L_("Favourites and vehicles cannot be kept because storage is blocked. On iPhone: Settings ▸ Apps ▸ Safari ▸ turn off \"Block All Cookies\". Private Browsing also discards saves when the tab closes.", "儲存功能被封鎖，常用同車輛資料無法保留。iPhone：設定 ▸ App ▸ Safari ▸ 關閉「封鎖所有 Cookie」。私密瀏覽亦會喺關閉分頁後清除。"))}</p></div>`;
  if (IS_IOS && !IS_INSTALLED()) return `<p class="note">💡 ${esc(L_("Saving here in Safari and in the Home Screen app are kept separately on iPhone. Add to Home Screen first (Share ▸ Add to Home Screen), then save your car and favourites inside that app so they stay.", "iPhone 會將 Safari 同主畫面 app 嘅儲存分開。請先加到主畫面（分享 ▸ 加入主畫面），再喺該 app 內儲存車輛同常用，資料就會保留。"))}</p>`;
  return "";
}

// ---------------------------------------------------------- origin -------
// ---- in-app dialog (replaces prompt/confirm/alert, which look broken in a
// Home Screen app and cannot be translated or styled) ----
let dlgResolve = null, dlgOpener = null;
function dialog({ title, text = "", fields = [], ok, cancel, okOnly = false, danger = false }) {
  return new Promise(resolve => {
    closeDialog(null);
    const el = $("dlg"); dlgOpener = document.activeElement; dlgResolve = resolve;
    const fld = fields.map(f => { const id = "dlg-" + f.id, lab = `<label for="${id}">${esc(f.label)}</label>`;
      if (f.type === "file") return `<div class="fld">${lab}<input id="${id}" type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif"></div>`;
      if (f.type === "select") return `<div class="fld">${lab}<select id="${id}">${f.options.map(o => `<option value="${esc(o[0])}"${o[0] === f.value ? " selected" : ""}>${esc(o[1])}</option>`).join("")}</select></div>`;
      if (f.type === "textarea") return `<div class="fld">${lab}<textarea id="${id}" rows="3" placeholder="${esc(f.placeholder || "")}">${esc(f.value || "")}</textarea></div>`;
      return `<div class="fld">${lab}<input id="${id}" type="${f.type || "text"}" placeholder="${esc(f.placeholder || "")}" value="${esc(f.value ?? "")}" autocomplete="off"></div>`; }).join("");
    el.innerHTML = `<div class="dlg-box"><h2 id="dlg-title">${esc(title)}</h2>${text ? `<p class="note">${esc(text)}</p>` : ""}${fld}<div class="row2">${okOnly ? "" : `<button class="secondary" id="dlg-cancel">${esc(cancel || L_("Cancel", "取消"))}</button>`}<button class="primary${danger ? " danger" : ""}" id="dlg-ok">${esc(ok || L_("OK", "確定"))}</button></div></div>`;
    el.hidden = false;
    const values = () => Object.fromEntries(fields.map(f => {
      const input = $("dlg-" + f.id);
      return [f.id, f.type === "file" ? input.files[0] : input.value];
    }));
    $("dlg-ok").onclick = () => closeDialog(fields.length ? values() : true);
    const c = $("dlg-cancel"); if (c) c.onclick = () => closeDialog(null);
    el.onclick = (e) => { if (e.target === el && !okOnly) closeDialog(null); };
    el.onkeydown = (e) => { if (e.key === "Enter" && e.target.type !== "file" && !["TEXTAREA", "SELECT", "BUTTON"].includes(e.target.tagName)) { e.preventDefault(); $("dlg-ok").click(); } };
    setTimeout(() => (el.querySelector("input, select, textarea") || $("dlg-ok")).focus(), 30);
  });
}
function closeDialog(result) {
  const el = $("dlg"); if (el.hidden && !dlgResolve) return;
  el.hidden = true; el.innerHTML = ""; const r = dlgResolve; dlgResolve = null;
  if (dlgOpener && document.contains(dlgOpener)) dlgOpener.focus({ preventScroll: true }); dlgOpener = null;
  if (r) r(result);
}
// Keyboard and switch-control users: keep Tab inside the open layer, and put
// focus back where it came from when the layer closes.
let sheetOpener = null;
function focusSheet() {
  const sheet = $("sheet");
  if (!sheet.contains(document.activeElement)) sheetOpener = document.activeElement;
  const close = sheet.querySelector("[data-close]");
  requestAnimationFrame(() => {
    if (close?.isConnected && !sheet.hidden && !sheet.contains(document.activeElement)) {
      close.focus({ preventScroll: true });
    }
  });
}
function trapTab(container, e) {
  const f = [...container.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter(x => !x.disabled && x.offsetParent !== null);
  if (!f.length) return; const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

// ---- backup & restore: the only way data crosses phones, or Safari ↔ Home Screen ----
async function backupCode() {
  const code = C.backupEncode(S), n = C.backupSummary(S);
  const text = L_(`搵車位 backup (${n.favs} favourites, ${n.vehicles} vehicles, ${n.places} places, ${n.visits} parked). On the other phone open the app → More → Restore and paste this code:\n\n${code}`, `搵車位 備份（${n.favs} 個常用、${n.vehicles} 架車、${n.places} 個地點、${n.visits} 個泊過嘅地方）。喺另一部手機開 app → 更多 → 還原，貼上此代碼：\n\n${code}`);
  if (navigator.share) { try { await navigator.share({ text }); } catch {} return; }
  try { await navigator.clipboard.writeText(text); toast(L_("Backup code copied", "已複製備份代碼")); }
  catch { await dialog({ title: L_("Backup code", "備份代碼"), fields: [{ id: "code", label: L_("Copy this text", "複製呢段文字"), type: "textarea", value: code }], okOnly: true }); }
}
async function restoreCode() {
  const v = await dialog({ title: L_("Restore from backup", "由備份還原"), text: L_("Paste the backup code from your other phone or from Safari. Favourites, vehicles and places on this device will be replaced.", "貼上另一部手機或 Safari 嘅備份代碼。呢部機上嘅常用、車輛同地點會被取代。"), fields: [{ id: "code", label: L_("Backup code", "備份代碼"), type: "textarea", placeholder: "CPHK1.…" }], ok: L_("Restore", "還原") });
  if (!v) return;
  const m = String(v.code).match(/CPHK1\.[A-Za-z0-9_\-\s]+/), r = C.backupDecode(m ? m[0] : v.code);
  if (!r.ok) { toast(r.error === "corrupt" ? L_("That code is damaged", "代碼已損壞") : L_("That is not a backup code", "唔係備份代碼")); return; }
  for (const [k, val] of Object.entries(r.data)) { S[k] = val; save(k); }
  S.filter = migrateFilter({ ...C.DEFAULT_FILTER(), ...(S.filter || {}) }); save("filter");
  S.visits = S.visits && typeof S.visits === "object" ? S.visits : {};
  document.documentElement.lang = S.lang === "en" ? "en-HK" : "zh-HK";
  const n = C.backupSummary(r.data); rerank(); render();
  toast(L_(`Restored ${n.favs} favourites, ${n.vehicles} vehicles, ${n.places} places, ${n.visits} parked`, `已還原 ${n.favs} 個常用、${n.vehicles} 架車、${n.places} 個地點、${n.visits} 個泊過嘅地方`));
}

// ---- issue reports reach the developer as a prefilled GitHub issue (no server, no e-mail exposed) ----
function sendReport(r) {
  if (!r) return; const cp = S.carparks.find(c => c.id === r.id), q = r.kind === "question";
  const title = q ? `[question] ${(r.details || "").replace(/\s+/g, " ").slice(0, 72)}` : `[${r.kind}] ${cp ? T_(cp.name) : r.id === "app" ? "App" : r.id}`;
  const body = (q ? [`Question: ${r.details || "-"}`]
    : [`Car park: ${cp ? `${cp.name.en || ""} / ${cp.name.tc || ""}` : r.id === "app" ? "(the app itself)" : "(not in current list)"}`, `ID: ${r.id}`, `Issue: ${r.kind}`, `Details: ${r.details || "-"}`])
    .concat([`Reported: ${new Date(r.at).toISOString()}`, `App: ${APP_VERSION} (web)`]).join("\n");
  r.sentAt = Date.now(); save("reports");
  window.open(`${REPO_URL}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}&labels=${q ? "question" : "bug"}`, "_blank", "noopener");
}
const reportKindLabel = (k) => T_(C.REPORT_KINDS.find(([id]) => id === k)?.[1] || C.lt(k, k));
const reportAbout = (r) => r.kind === "question" ? L_("Question", "問題") : r.id === "app" ? "App" : rec(r.id) ? T_(rec(r.id).cp.name) : r.id;

// ---- 💬 assistant: a conversation over the data already here. Everything that
// understands a message is in core.js (chatIntents, chatPickCarPark, chatFacts,
// chatNearest); this part only keeps the transcript, draws it, and walks an
// error report through its steps. Nothing leaves the phone until the user taps
// "Send to developer", which opens the usual prefilled GitHub issue. ----
const chat = { open: false, msgs: [], drawn: 0, chips: [], flow: null, cpId: null, pending: null, acts: new Map(), nextAct: 1, opener: null };
const chatCtx = (id) => ({ now: S.now, vehicle: vehicle(), isPH: C.isPublicHoliday(S.now, S.holidays), holidays: S.holidays, pattern: pat(id), later: patLater(id) });
function act(label, fn) { const id = String(chat.nextAct++); chat.acts.set(id, fn); return { id, label }; }
const say = (text) => act(text, () => chatInput(text));   // a chip that counts as typing it
function chatSay(text, actions = [], chips = []) { chat.msgs.push({ who: "bot", text, actions, at: Date.now() }); chat.chips = chips; chatRender(); }
function chatUserSaid(text) { chat.msgs.push({ who: "user", text, actions: [], at: Date.now() }); chat.chips = []; chatRender(); }
// Only new messages are added to the log (it is an aria-live region: redrawing
// it all would have a screen reader read the whole conversation again).
function chatRender() {
  const log = $("chat-log"); if (!log) return;
  if (chat.drawn > chat.msgs.length) { log.innerHTML = ""; chat.drawn = 0; }
  for (const m of chat.msgs.slice(chat.drawn)) log.insertAdjacentHTML("beforeend", `<div class="msg ${m.who}"><div class="bubble">${esc(m.text)}</div>${m.actions.length ? `<div class="msg-acts">${m.actions.map(a => `<button class="chat-btn" data-chat-act="${esc(a.id)}">${esc(a.label)}</button>`).join("")}</div>` : ""}</div>`);
  chat.drawn = chat.msgs.length;
  $("chat-chips").innerHTML = chat.chips.map(c => `<button class="chip" data-chat-act="${esc(c.id)}">${esc(c.label)}</button>`).join("");
  log.scrollTop = log.scrollHeight;
}
function chatLabels() {
  $("chat-fab").innerHTML = icon("chat", 22); $("map-locate").innerHTML = icon("locate", 22);
  $("map-locate").setAttribute("aria-label", L_("Recenter", "返回目前位置"));
  $("chat-title").textContent = L_("Assistant", "小助手"); $("chat-close").textContent = L_("Close", "關閉");
  $("chat-reset").setAttribute("aria-label", L_("New conversation", "重新開始")); $("chat-in").placeholder = L_("Ask about a car park…", "問下停車場…");
  $("chat-in").setAttribute("aria-label", L_("Message", "訊息")); $("chat-send").setAttribute("aria-label", L_("Send", "傳送"));
  $("chat-fab").setAttribute("aria-label", L_("Assistant: ask a question or report an error", "小助手：查詢或報告錯誤"));
}
function openChat(opts = {}) {
  const el = $("chat"); if (chat.open) return; chat.opener = document.activeElement;
  const context = sheetFor;   // the car park on screen is what a question is probably about
  if (!$("sheet").hidden) closeSheet();
  if ($("search").classList.contains("on")) closeSearch();
  chatLabels(); el.hidden = false; setTimeout(() => el.classList.add("on"), 10); chat.open = true; $("chat-fab").hidden = true;
  if (context && rec(context)) chat.cpId = context;
  if (opts.report) startReport(opts.report, opts.kind || null);
  else if (!chat.msgs.length) chatWelcome();
  else chatRender();
  setTimeout(() => el.focus({ preventScroll: true }), 60);   // the panel, not the input: no keyboard until it is wanted
}
function closeChat() {
  const el = $("chat"); if (!chat.open) return; el.classList.remove("on"); setTimeout(() => { el.hidden = true; }, 200); chat.open = false; $("chat-fab").hidden = false;
  if (chat.opener && document.contains(chat.opener)) chat.opener.focus({ preventScroll: true }); chat.opener = null;
}
function chatReset() { chat.msgs = []; chat.drawn = 0; $("chat-log").innerHTML = ""; chat.flow = null; chat.pending = null; chat.acts.clear(); chatWelcome(); }
function chatHomeChips() {
  return [act("⚑ " + L_("Report an error", "報告錯誤"), () => startReport(chat.cpId, null, [], true)),
    act("📍 " + L_("Nearest spaces", "附近有位"), () => chatInput(L_("nearest spaces", "附近邊度有位"))),
    act("$ " + L_("Fees at…", "收費…"), () => chatAskWhich(["fee"])),
    act("↕ " + L_("Height limit at…", "限高…"), () => chatAskWhich(["height"])),
    act("❓ " + L_("How the app works", "點用呢個 app"), () => chatHelp())];
}
function chatWelcome() {
  const name = chat.cpId && rec(chat.cpId) ? T_(rec(chat.cpId).cp.name) : null;
  chatSay(L_("Hi! Ask me about any car park: fees, height limit, opening hours, EV charging or spaces right now. Or tell me something is wrong and I'll file the report.", "你好！可以問我任何停車場嘅收費、限高、開放時間、充電或者而家有冇位。又或者話我知有咩錯，我會幫你填報告。")
    + (name ? L_(`\n\nYou were looking at ${name}; questions without a name are taken to be about it.`, `\n\n你啱啱睇緊 ${name}，冇講名嘅問題會當係問佢。`) : ""), [], chatHomeChips());
}
function chatHelp() {
  const ex = [L_("How much is Festival Walk?", "又一城收費幾錢？"), L_("Height limit at Pacific Place", "太古廣場限高幾多？"), L_("Is Harbour City open now?", "海港城而家開唔開？"), L_("Nearest spaces", "附近邊度有位"), L_("How do I back up?", "點樣備份？")];
  chatSay(L_("Try asking:\n", "可以咁問：\n") + ex.map(x => "• " + x).join("\n") + L_("\nOr say \"report\" to tell me something is wrong. I answer from the data already on this phone, so I also work offline.", "\n或者講「報告」話我知有咩錯。我用嘅係手機上已有嘅資料，所以離線都用得。"), [], ex.map(say));
}
function chatSend() { const inp = $("chat-in"), text = inp.value.trim(); if (!text) return; inp.value = ""; chatInput(text); }
function chatInput(text) { chatUserSaid(text); try { chatHandle(text); } catch (e) { logError("assistant", e.message || String(e)); chatUnknown(text); } }
function chatHandle(text) {
  if (chat.flow) return flowInput(text);
  const { ids, query } = C.chatIntents(text);
  const asked = ids.filter(i => C.CHAT_FACT_INTENTS.includes(i)), facts = asked.length ? asked : (chat.pending || []);
  chat.pending = null;
  if (ids.includes("report")) { const pick = C.chatPickCarPark(query, S.carparks), kind = C.reportKindFor(ids);
    if (pick.best) return startReport(pick.best.id, kind);
    return pick.hits.length || query ? startReport(null, kind, pick.hits) : startReport(chat.cpId, kind, [], true); }
  if (ids.includes("nearest") || (ids.includes("spaces") && !query && !chat.cpId)) return chatNearestAnswer();
  if ((facts.length || query) && !S.carparks.length) return chatSay(L_("The car park list has not loaded yet. Give it a moment and ask again.", "停車場資料仲未載入，請稍等再問。"), [], chatHomeChips());
  const pick = C.chatPickCarPark(query, S.carparks);
  if (pick.best) return chatAnswerCP(pick.best.id, facts);
  if (pick.hits.length) return chatSay(L_("Which one do you mean?", "你指邊一個？"), [], pick.hits.map(cp => act(T_(cp.name), () => chatAnswerCP(cp.id, facts))));
  if (facts.length && !query && chat.cpId && rec(chat.cpId)) return chatAnswerCP(chat.cpId, facts);   // "and the height?" — the car park we were on
  if (facts.length && !query) return chatAskWhich(facts);
  const faq = ids.map(i => C.chatFAQ(i, S.lang)).find(Boolean);
  if (faq) return chatSay(faq, [act("✉ " + L_("Still have a question? Send it", "仲有問題？傳送"), () => offerQuestion(text))], chatHomeChips());
  if (ids.includes("greeting")) return chatSay(L_("Hello! What do you need?", "你好！有咩可以幫你？"), [], chatHomeChips());
  if (ids.includes("thanks")) return chatSay(L_("You're welcome. Drive safely!", "唔使客氣，小心駕駛！"), [], chatHomeChips());
  if (ids.includes("help")) return chatHelp();
  const sentence = /[\u3400-\u9fff]/.test(query) ? query.length > 6 : query.split(" ").length > 3;
  if (query && (ids.length || !sentence)) return chatSay(L_(`I can't find a car park called "${query}". Try the mall, building or street name.`, `搵唔到叫「${query}」嘅停車場，試下用商場、大廈或者街道名。`), [act("✉ " + L_("Ask the developer", "問開發者"), () => offerQuestion(text))], nearbyChips(facts));
  return chatUnknown(text);
}
function chatUnknown(text) {
  chatSay(L_("I'm not sure about that one. I can answer questions about a car park (fees, height, hours, EV, spaces), explain how the app works, or send your question to the developer.", "呢個我唔太清楚。我可以答停車場嘅收費、限高、開放時間、充電、空位，解釋 app 點用，或者將你嘅問題傳送給開發者。"),
    text ? [act("✉ " + L_("Send to developer", "傳送給開發者"), () => offerQuestion(text))] : [], chatHomeChips());
}
function offerQuestion(text) {
  const rep = { id: "question", kind: "question", details: text, at: Date.now() }; S.reports.unshift(rep); save("reports"); sendReport(rep);
  chatSay(L_("GitHub is opening with your question filled in; posting needs a free GitHub account. The question is also kept under More ▸ My issue reports.", "GitHub 正開啟並填好你嘅問題；發佈需要免費 GitHub 帳戶。問題亦會保存喺 更多 ▸ 我嘅問題報告。"), [], chatHomeChips());
  if (S.tab === "more") renderMore();
}
const FACT_CHIPS = () => [["spaces", L_("Spaces now", "而家有冇位")], ["fee", L_("Fees", "收費")], ["height", L_("Height", "限高")], ["hours", L_("Hours", "開放時間")], ["ev", L_("EV", "充電")], ["pattern", L_("Typical hour", "時段參考")]];
function chatAnswerCP(id, facts) {
  const r = rec(id); if (!r) return chatUnknown("");
  chat.cpId = id;
  const asked = facts.filter(f => f !== "navigate"), lines = C.chatFacts(asked, r, chatCtx(id), S.lang);
  if (facts.includes("navigate")) lines.push(L_("Tap Navigate for directions.", "撳「導航」就有路線。"));
  const text = `${T_(r.cp.name)}${asked.length ? "" : "\n" + T_(r.cp.address)}\n${lines.join("\n")}`;
  const actions = [act("ⓘ " + L_("Details", "詳情"), () => { closeChat(); openDetail(id); }), act("➤ " + L_("Navigate", "導航"), () => navigateTo(id)), act("⚑ " + L_("Report wrong info", "報告資料有錯"), () => startReport(id, C.reportKindFor(asked)))];
  const chips = asked.length ? FACT_CHIPS().filter(([k]) => !asked.includes(k)).map(([k, l]) => act(l, () => chatAnswerCP(id, [k]))) : [];
  chatSay(text, actions, [...chips, act(L_("Something else", "其他問題"), () => chatSay(L_("Go ahead.", "請講。"), [], chatHomeChips()))]);
}
// The car parks a name-less question is most likely about: the one on screen, favourites, then the nearest.
function candidateIds() {
  const ids = [], push = (id) => { if (id && !ids.includes(id) && rec(id)) ids.push(id); };
  push(chat.cpId); for (const f of S.favs) push(f.id); for (const r of S.ranked.slice(0, 6)) push(r.id);
  return ids.slice(0, 4);
}
const nearbyChips = (facts) => candidateIds().map(id => act(T_(rec(id).cp.name), () => chatAnswerCP(id, facts)));
function chatAskWhich(facts) { chat.pending = facts; chatSay(L_("Which car park? Type its name, or pick one:", "邊個停車場？打個名，或者揀一個："), [], nearbyChips(facts)); }
function chatNearestAnswer() {
  if (!originPoint()) return chatSay(L_("I don't know where you are yet. Allow location, or search a destination on the Find tab, then ask again.", "我仲未知你喺邊。請允許定位，或者喺「搵車位」搜尋目的地，再問一次。"),
    [act(L_("Allow location", "允許定位"), () => { S.onboarded = true; save("onboarded"); startGeo(); closeChat(); }), act(L_("Search a destination", "搜尋目的地"), () => { closeChat(); openSearch("dest"); })], chatHomeChips());
  const near = C.chatNearest(S.all, S.lang, 3);
  if (!near.length) return chatSay(L_(`No live spaces reported near ${originLabel()} right now. The Find tab lists everything, including car parks with no live data.`, `${originLabel()}附近而家冇即時空位紀錄。「搵車位」會列出全部，包括冇即時資料嘅停車場。`), [], chatHomeChips());
  chatSay(L_(`Nearest with spaces right now, from ${originLabel()}:\n`, `由${originLabel()}計，而家最近有位嘅：\n`) + near.map((x, i) => `${i + 1}. ${x.text}`).join("\n"), near.map(x => act(T_(rec(x.id).cp.name), () => chatAnswerCP(x.id, []))), chatHomeChips());
}
// ---- error report, step by step: which car park → what is wrong → details → save / send ----
function startReport(cpId, kind, hits = [], fromContext = false) {
  chat.flow = { step: "cp", cpId: null, kind, details: "" }; chat.pending = null;
  const appIssue = act(L_("Not about a car park (app problem)", "唔關停車場事（app 問題）"), () => { chat.flow.cpId = "app"; flowStep("kind"); });
  if (cpId && rec(cpId) && !fromContext) { chat.flow.cpId = cpId; return flowStep("kind"); }
  if (cpId && rec(cpId)) return chatSay(L_(`Is this about ${T_(rec(cpId).cp.name)}?`, `係咪關於「${T_(rec(cpId).cp.name)}」？`), [],
    [act("✓ " + L_("Yes", "係"), () => { chat.flow.cpId = cpId; flowStep("kind"); }), act(L_("Another car park", "另一個停車場"), () => startReport(null, kind)), appIssue]);
  if (hits.length) return chatSay(L_("Which car park is this about?", "係邊個停車場？"), [], [...hits.map(cp => act(T_(cp.name), () => { chat.flow.cpId = cp.id; flowStep("kind"); })), appIssue]);
  chatSay(L_("Which car park is this about? Type its name, or pick one:", "係邊個停車場？打個名，或者揀一個："), [], [...candidateIds().map(id => act(T_(rec(id).cp.name), () => { chat.flow.cpId = id; flowStep("kind"); })), appIssue]);
}
function flowStep(step) {
  const f = chat.flow; f.step = step;
  const name = () => f.cpId === "app" ? "App" : T_(rec(f.cpId).cp.name);
  if (step === "kind") {
    if (f.kind) return flowStep("details");
    const kinds = C.REPORT_KINDS.filter(([k]) => f.cpId === "app" ? ["app", "other"].includes(k) : k !== "app");
    return chatSay(L_(`Reporting ${name()}. What is wrong?`, `報告「${name()}」。有咩問題？`), [], kinds.map(([k, l]) => act(T_(l), () => { f.kind = k; flowStep("details"); })));
  }
  if (step === "details") return chatSay(L_("What did you see? Type the details, or skip.", "你見到啲咩？打低詳情，或者跳過。"), [], [act(L_("Skip", "跳過"), () => { flowStep("confirm"); })]);
  if (step === "confirm") return chatSay(`${name()}\n${reportKindLabel(f.kind)}${f.details ? "\n" + f.details : ""}`,
    [act("✉ " + L_("Save & send to developer", "儲存並傳送給開發者"), () => finishReport(true)), act(L_("Save only", "淨係儲存"), () => finishReport(false)), act(L_("Cancel", "取消"), () => cancelReport())], []);
}
function cancelReport() { chat.flow = null; chatSay(L_("Cancelled.", "已取消。"), [], chatHomeChips()); }
function flowInput(text) {
  const f = chat.flow;
  if (/^(cancel|stop|quit|never ?mind|取消|唔要|算了|算啦)/i.test(text.trim())) return cancelReport();
  if (f.step === "cp") {
    const pick = C.chatPickCarPark(C.chatIntents(text).query || text, S.carparks);
    if (pick.best) { f.cpId = pick.best.id; return flowStep("kind"); }
    if (pick.hits.length) return chatSay(L_("Which one?", "邊一個？"), [], pick.hits.map(cp => act(T_(cp.name), () => { f.cpId = cp.id; flowStep("kind"); })));
    return chatSay(L_(`No car park called "${text}" in the list. Try the mall, building or street name.`, `名單上冇叫「${text}」嘅停車場，試下用商場、大廈或者街道名。`), [], [act(L_("Not about a car park (app problem)", "唔關停車場事（app 問題）"), () => { f.cpId = "app"; flowStep("kind"); })]);
  }
  if (f.step === "kind") { const k = C.reportKindFor(C.chatIntents(text).ids); if (k) { f.kind = k; return flowStep("details"); } f.kind = "other"; f.details = text; return flowStep("confirm"); }
  if (f.step === "details") { f.details = text; return flowStep("confirm"); }
  if (/^(y|yes|ok|okay|send|sure|好|係|傳送|確定)/i.test(text.trim())) return finishReport(true);
  if (/^(n|no|nope|唔|不)/i.test(text.trim())) return cancelReport();
  f.details = (f.details ? f.details + "\n" : "") + text; return flowStep("confirm");
}
function finishReport(send) {
  const f = chat.flow; chat.flow = null;
  const rep = { id: f.cpId, kind: f.kind, details: f.details.trim(), at: Date.now() }; S.reports.unshift(rep); save("reports");
  if (send) sendReport(rep);
  chatSay(send ? L_("Saved, and GitHub is opening with the report filled in (posting needs a free GitHub account). It is kept under More ▸ My issue reports.", "已儲存，GitHub 正開啟並填好報告（發佈需要免費 GitHub 帳戶）。報告保存喺 更多 ▸ 我嘅問題報告。")
    : L_("Saved on this device under More ▸ My issue reports. You can send it to the developer from there any time.", "已存喺本機：更多 ▸ 我嘅問題報告。隨時可以由嗰度傳送給開發者。"), [], chatHomeChips());
  if (S.tab === "more") renderMore();
}

// ---- base map layers with automatic fallback ----
let onMapReturn = null;
function watchBaseTiles(m, base) {
  // Use the actual visible tiles, without separate probe requests. A small
  // entrance map may have only two tiles. One missing edge tile is harmless.
  const missing = new Set();
  let timer;
  function stop() { clearTimeout(timer); timer = null; }
  function check() {
    stop();
    if (!missing.size || tileProvider !== "gov" || !m.hasLayer(base)) return;
    const view = m.getContainer().getBoundingClientRect();
    if (!S.online || !view.width || !view.height) {
      // A hidden map has no measurable area. Recheck when it is visible
      // instead of downloading another layer while the user is elsewhere.
      if (m === map) onMapReturn = check;
      return;
    }
    let blank = 0;
    for (const tile of missing) {
      const r = tile.getBoundingClientRect();
      blank += Math.max(0, Math.min(view.right, r.right) - Math.max(view.left, r.left))
             * Math.max(0, Math.min(view.bottom, r.bottom) - Math.max(view.top, r.top));
    }
    if (blank < view.width * view.height / 2) return;
    tileProvider = "osm";
    logError("mapapi.geodata.gov.hk", "base tiles failed or timed out, switched to OpenStreetMap");
    for (const mm of [map, miniMap]) if (mm) relayer(mm);
    toast(L_("Government map unavailable, using OpenStreetMap", "政府地圖暫時用唔到，改用 OpenStreetMap"));
  }
  base.on("tileloadstart", ({ tile }) => {
    missing.add(tile);
    timer ??= setTimeout(check, 6000);
  });
  base.on("tileload tileunload tileabort", ({ tile }) => {
    missing.delete(tile);
    if (!missing.size) stop();
  });
  // Leaflet fires load after all responses, including errors. Let it finish
  // that callback before removing the layer. The timer handles hung requests.
  base.on("load", () => { if (missing.size) queueMicrotask(check); });
  base.on("remove", stop);
}
function addBaseLayers(m) {
  const p = TILES[tileProvider], layers = [L.tileLayer(p.base, { maxZoom: 19, attribution: p.attribution })];
  if (p.label) layers.push(L.tileLayer(p.label(S.lang), { maxZoom: 19 }));
  if (tileProvider === "gov") watchBaseTiles(m, layers[0]);
  layers.forEach(l => l.addTo(m));
}
function relayer(m) {
  if (m === map && S.tab !== "map") { onMapReturn = () => relayer(m); return; }
  m.eachLayer(l => { if (l instanceof L.TileLayer) m.removeLayer(l); });
  addBaseLayers(m);
}

function originPoint() {
  if (S.origin.type === "place") { const c = S.origin.place?.coordinate; return c && C.inHK(c) ? c : null; }
  const p = S.fixed || S.geo.pos; return p && C.inHK(p) ? p : null;
}
const outsideHK = () => S.origin.type === "current" && !!(S.fixed || S.geo.pos) && !C.inHK(S.fixed || S.geo.pos);
function activeStation() {
  const place = S.origin.type === "place" && S.origin.place;
  return place?.kind === "station" && STATIONS.find(station => station.id === place.stationId);
}
function originLabel() { return S.origin.type === "place" ? T_(activeStation()) || S.origin.place.title : L_("Current location", "而家位置"); }

let geoWatch = null;
function startGeo() {
  if (S.fixed || !("geolocation" in navigator) || geoWatch != null) return;
  S.geo.status = "asking";
  geoWatch = navigator.geolocation.watchPosition(p => {
    S.geo.pos = { lat: p.coords.latitude, lng: p.coords.longitude }; S.geo.status = "ok"; S.geo.error = null; rerank(); render(); checkArrival();
  }, e => {
    S.geo.status = e.code === 1 ? "denied" : "error"; S.geo.error = e.message; render();
  }, { enableHighAccuracy: true, maximumAge: 60e3, timeout: 15e3 });
}

// ------------------------------------------------------------ loading ----
function logError(url, msg) { S.errors = C.pushError(S.errors, { at: Date.now(), url: String(url).replace(/^https?:\/\//, "").slice(0, 70), msg: String(msg).slice(0, 120) }); save("errors"); }
// Every network call goes through here: a hard timeout (a hung government
// response used to freeze the refresh silently), one retry, and a local log
// the user can read under More ▸ Diagnostics.
async function fetchBody(url, read, opts = {}) {
  const { timeout = FETCH_TIMEOUT, retries = 1, quiet = false, ...init } = opts;
  for (let attempt = 0; ; attempt++) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeout);
    try {
      const response = await fetch(url, { cache: "no-store", ...init, signal: ctl.signal });
      if (!response.ok) throw new Error("HTTP " + response.status);
      // Keep the timeout active until the body has arrived, including on slow mobile connections.
      return await read(response);
    }
    catch (e) {
      const msg = e.name === "AbortError" ? `timeout ${timeout / 1000}s` : (e.message || String(e));
      if (attempt >= retries || !S.online) { if (!quiet) logError(url, msg); throw new Error(msg); }
      await new Promise(res => setTimeout(res, 700 * (attempt + 1)));
    } finally { clearTimeout(timer); }
  }
}
const fetchJSON = (url, opts) => fetchBody(url, response => response.json(), opts);
const fetchText = (url, opts) => fetchBody(url, response => response.text(), opts);

async function loadStatic() {
  // A missing supplement must not stop the live feed. Retry just the missing
  // files on the next refresh, keeping the successful ones in memory.
  const supplement = path => fetchJSON(path, { retries: 0 }).catch(() => null);
  const [osm, entrances, curated, districtFixes, calendar] = await Promise.all([
    S.static?.osm ?? supplement("data/osm_carparks.json").then(doc => doc && C.osmCarParks(doc)),
    S.static?.entrances ?? supplement("data/osm_entrances.json"),
    S.static?.curated ?? supplement("data/curated_carparks.json"),
    S.static?.districtFixes ?? supplement("data/district_fixes.json"),
    S.holidays ? null : supplement("data/holidays.json"),
  ]);
  S.static = { osm, entrances, curated, districtFixes };
  if (Array.isArray(calendar?.dates)) S.holidays = new Set(calendar.dates);
}

function rebuildCarParks() {
  let list = C.mergeSameCarPark([...S.feed]);          // also folds twins in a feed cached before merging existed
  const ids = new Set(list.map(c => c.id));
  for (const z of S.meters.zones) if (!ids.has(z.id)) list.push(z);
  if (S.static) { list = C.dedupe(list, S.static.osm || []); list = C.applyCurated(list, S.static.curated); list = C.attachEntrances(list, S.static.entrances); list = C.applyDistrictFixes(list, S.static.districtFixes); }
  S.carparks = list;
  adoptMergedIds(list);
}
// Favourites, recents, visits and a running session saved under the id of a
// listing that is now folded into its twin follow it to the merged car park.
function adoptMergedIds(list) {
  const to = new Map(); for (const cp of list) for (const alt of cp.altIds || []) to.set(alt, cp.id);
  if (!to.size) return;
  const mv = (id) => to.get(id) || id, once = () => { const seen = new Set(); return (x) => !seen.has(x.id) && !!seen.add(x.id); };
  if (S.favs.some(f => to.has(f.id))) { S.favs = S.favs.map(f => ({ ...f, id: mv(f.id) })).filter(once()); save("favs"); }
  if (S.recents.some(x => to.has(x.id))) { S.recents = S.recents.map(x => ({ ...x, id: mv(x.id) })).filter(once()); save("recents"); }
  if (Object.keys(S.visits).some(k => to.has(k))) {
    const v = {}; for (const [k, x] of Object.entries(S.visits)) { const id = mv(k), o = v[id]; v[id] = o ? { ...o, n: (o.n || 0) + (x.n || 0), lastAt: Math.max(o.lastAt || 0, x.lastAt || 0) } : x; }
    S.visits = v; save("visits");
  }
  if (!savingSession && S.session && to.has(S.session.id) && !syncParkingSession()) {
    S.session = { ...S.session, id: mv(S.session.id) };
    persistSession(S.session);
  }
}

async function loadInfo(force) {
  const cached = await IDB.get("info");
  if (cached && !S.feed.length) { S.feed = cached.carparks; S.infoAt = cached.format === C.FEED_FORMAT ? cached.at : 0; }   // older format: show it, fetch afresh
  if (!force && !S.directoryFallback && S.infoAt && Date.now() - S.infoAt < REFRESH.info && S.feed.length) return;
  try {
    const [en, tc] = await Promise.all([fetchJSON(FEEDS.info("en")), fetchJSON(FEEDS.info("tc"))]);
    const parks = C.normalizeInfo(en.results || [], tc.results || []);
    if (!parks.length) throw new Error(L_("feed returned no car parks", "資料庫冇停車場"));
    S.feed = parks; S.infoAt = Date.now(); S.lastError = null; S.directoryFallback = false;
    await IDB.set("info", { carparks: parks, at: S.infoAt, format: C.FEED_FORMAT });
  } catch (e) {
    S.lastError = e.message;
    // Keep a newer successful phone download. The bundled list contains
    // locations and published fees only, never availability.
    if (!S.checkedCarBundle) {
      const dir = await fetchJSON("data/carparks.json", { quiet: true, retries: 0 }).catch(() => null);
      S.checkedCarBundle = !!dir?.carparks?.length;
      if (dir?.format === C.FEED_FORMAT && Number.isFinite(dir.at) && dir.at > (S.infoAt || 0) &&
          Array.isArray(dir.carparks) && dir.carparks.length && dir.carparks.every(p => p?.id && C.inHK(p))) {
        S.feed = dir.carparks;
        S.infoAt = dir.at;
        S.directoryFallback = true;
      }
    }
  }
}

async function loadMeters(force) {
  const cached = await IDB.get("meters");
  if (cached && !S.meters.zones.length) { S.meters = { zones: cached.zones, index: cached.index }; S.metersAt = cached.at; S.metersFromSnapshot = !!cached.snapshot; }
  if (!S.meters.zones.length || (!S.checkedMeterBundle && (S.metersFromSnapshot || Date.now() - S.metersAt >= REFRESH.meters))) {
    // Bundled snapshot (1.7 MB, cached by the service worker) instead of the
    // 4.8 MB government CSV on first open. The CSV is fetched once a week.
    try {
      const snap = await fetchJSON("data/meter_zones.json");
      if (snap.zones?.length && snap.index && Number.isFinite(snap.at) && snap.at > (S.metersAt || 0)) {
        S.meters = { zones: snap.zones, index: snap.index };
        S.metersAt = snap.at; S.metersFromSnapshot = true;
        await IDB.set("meters", { ...S.meters, at: snap.at, snapshot: true });
      }
      S.checkedMeterBundle = true;
    } catch {}
  }
  const age = S.metersAt ? Date.now() - S.metersAt : Infinity;
  if (!S.online) return;
  if (!force && S.meters.zones.length && age < (S.metersFromSnapshot ? REFRESH.metersSnapshot : REFRESH.meters)) return;
  try {
    const text = await fetchText(FEEDS.meterInfo, { timeout: 60e3, retries: 0 });
    const m = C.meterZones(text);
    if (m.zones.length) { S.meters = m; S.metersAt = Date.now(); S.metersFromSnapshot = false; await IDB.set("meters", { ...m, at: S.metersAt }); }
  } catch (e) { /* meters are optional; car parks still work */ }
}

// Typical availability, recorded hourly by .github/workflows/patterns.yml.
// Four small slices: this hour and the next three, so the app can say both
// "usually tight now" and "usually easier in two hours".
async function loadPatterns() {
  const key = C.sliceFor(Date.now());
  if (S.patterns.key === key && S.patterns.ids.length) return false;
  try {
    if (!S.patterns.ids.length) {
      const idx = await fetchJSON("data/patterns/index.json", { timeout: 8000, retries: 0, quiet: true });
      S.patterns.ids = idx?.version === 1 && Array.isArray(idx.ids) ? idx.ids : [];
      S.patterns.have = Array.isArray(idx?.slices) ? new Set(idx.slices) : null;   // null = older index, just try
    }
    if (!S.patterns.ids.length) return false;
    const now = Date.now();
    const have = S.patterns.have;
    const got = await Promise.all([0, 1, 2, 3].map(async (inHours) => {
      const name = C.sliceFor(now + inHours * 3600e3);
      if (have && !have.has(name)) return { inHours, map: {}, at: null };   // that hour has not been recorded yet
      try {
        const j = await fetchJSON(`data/patterns/${name}.json`, { timeout: 8000, retries: 0, quiet: true });
        return { inHours, map: recentPatterns(S.patterns.ids, j, now), at: j?.at || null };
      } catch { return { inHours, map: {}, at: null }; }
    }));
    S.patterns = { ids: S.patterns.ids, have, now: got[0].map, later: got.slice(1), key, at: got[0].at };
    return Object.keys(S.patterns.now).length > 0;
  } catch { /* the app is fully usable without any history */ }
  return false;
}
function recentPattern(at) {
  const age = Date.now() - Date.parse(at);
  return age >= 0 && age <= HISTORY.days * 86400e3;
}
const pat = (id) => recentPattern(S.patterns.at) ? S.patterns.now?.[id] || null : null;
const patLater = (id) => (S.patterns.later || []).filter(x => recentPattern(x.at))
  .map(x => ({ inHours: x.inHours, p: x.map?.[id] || null }));
const dayTypeLabel = () => [L_("weekdays", "平日"), L_("Saturdays", "星期六"), L_("Sundays", "星期日")][C.dayType(Date.now())];

// The whole day at one day type, for the "typical day" chart on a car park's
// page: 24 small slices, fetched the first time a page needs them and kept for
// the session (the service worker keeps them for offline use too).
const patternDays = {};
let chartFor = null, chartDay = null, chartHour = null;
async function loadPatternDay(dt) {
  if (patternDays[dt]) return patternDays[dt];
  if (!S.patterns.ids.length) await loadPatterns();
  if (!S.patterns.ids.length) return null;
  const have = S.patterns.have;
  const day = await Promise.all(Array.from({ length: C.PATTERN.hours }, async (_, h) => {
    const name = C.sliceName(dt, h);
    if (have && !have.has(name)) return null;                                    // not recorded yet
    try {
      const slice = await fetchJSON(`data/patterns/${name}.json`, { timeout: 8000, retries: 0, quiet: true });
      return recentPatterns(S.patterns.ids, slice, Date.now());
    }
    catch { return null; }
  }));
  if (day.some(map => map && Object.keys(map).length)) patternDays[dt] = day;
  return day;
}
const DAY_TABS = () => [L_("Weekdays", "平日"), L_("Saturday", "星期六"), L_("Sunday", "星期日")];
const DAY_WORDS = () => [L_("weekdays", "平日"), L_("Saturdays", "星期六"), L_("Sundays", "星期日")];
const hourSpan = (h) => `${String(h).padStart(2, "0")}:00–${String(h + 1).padStart(2, "0")}:00`;
function dayChartHTML(id, finished = false) {
  const today = C.dayType(Date.now()), dt = chartDay ?? today, names = DAY_TABS();
  const tabs = `<div class="seg daytabs" role="radiogroup" aria-label="${esc(L_("Day", "日子"))}">${names.map((n, i) =>
    `<button role="radio" aria-checked="${i === dt}" data-chartday="${i}">${esc(n)}</button>`).join("")}</div>`;
  const day = patternDays[dt];
  if (!day && !finished) return tabs + `<p class="note">${esc(L_("Loading the typical day…", "載入緊平時嘅一日……"))}</p>`;
  const prof = C.dayProfile(day, id);
  if (prof.recorded < 3) return tabs + `<p class="note">${esc(L_(`Not enough readings yet for ${DAY_WORDS()[dt]}. This fills in as the hourly history grows.`, `${names[dt]}未有足夠紀錄，會隨住每小時紀錄慢慢填滿。`))}</p>`;
  const nowH = dt === today ? C.hourOf(Date.now()) : null;
  const best = prof.hours.filter(x => x.verdict).reduce((a, x) => (a && a.ease >= x.ease ? a : x), null);
  const sel = prof.hours[chartHour ?? nowH ?? best.hour];
  const summary = C.daySummary(prof, S.lang);
  const bars = prof.hours.map(x => {
    const label = `${hourSpan(x.hour)}: ${x.verdict ? C.patternText(x.p, S.lang) : L_("not enough readings yet", "未有足夠紀錄")}`;
    return `<button class="bar ${x.verdict ? esc(x.verdict.kind) : "none"}${x.hour === nowH ? " now" : ""}" style="--h:${x.ease ?? 0}" data-chart-hour="${x.hour}" aria-pressed="${x.hour === sel.hour}" aria-label="${esc(label)}"></button>`;
  }).join("");
  const detail = sel.verdict
    ? `${C.patternText(sel.p, S.lang)} · ${L_(`${sel.verdict.samples} readings`, `${sel.verdict.samples} 次紀錄`)}`
    : L_("Not enough readings yet for this hour.", "呢個時段未有足夠紀錄。");
  return tabs + (summary ? `<p class="hist-sum">${esc(summary)}</p>` : "")
    + `<div class="daychart" role="group" aria-label="${esc(L_(`Typical free spaces by hour on ${DAY_WORDS()[dt]}`, `${names[dt]}每小時平時嘅空位`))}">${bars}</div>`
    + `<div class="dayaxis" aria-hidden="true"><span>00</span><span>06</span><span>12</span><span>18</span></div>`
    + `<p class="hist-hour"><b>${sel.hour === nowH ? esc(L_("Now", "而家")) + " · " : ""}${hourSpan(sel.hour)}</b> · ${esc(detail)}</p>`;
}
function showDayChart(id) {
  const dt = chartDay ?? C.dayType(Date.now());
  if (patternDays[dt] || !$("daychart")) return;
  loadPatternDay(dt).then(() => {
    if (sheetFor === id && $("daychart") && dt === (chartDay ?? C.dayType(Date.now()))) {
      $("daychart").innerHTML = dayChartHTML(id, true);
    }
  });
}

let vacancyCacheLoaded = false;

async function restoreVacancy() {
  if (vacancyCacheLoaded) return;
  vacancyCacheLoaded = true;
  const cached = await IDB.get("vac");
  for (const [id, readings] of Object.entries(cached?.vac || {})) {
    const key = id.startsWith("meter:") ? "meters" : "carparks";
    const feed = S.vacancyFeeds[key];
    feed.readings[id] = readings;
    feed.state = "cached";
    // Older caches stored one combined fetch time. Use the newest reading in
    // each source as a conservative age until a separate fetch succeeds.
    for (const reading of Object.values(readings)) {
      if (Number.isFinite(reading.updatedAt) && reading.updatedAt <= Date.now()) {
        feed.at = Math.max(feed.at ?? 0, reading.updatedAt);
      }
    }
  }
  for (const [key, feed] of Object.entries(S.vacancyFeeds)) {
    if (Number.isFinite(cached?.receivedAt?.[key])) feed.at = cached.receivedAt[key];
  }
  if (Number.isFinite(cached?.meterSourceAt) && cached.meterSourceAt <= Date.now()) {
    S.vacancyFeeds.meters.sourceAt = cached.meterSourceAt;
  }
}

async function refreshVacancyFeed(feed, url, interval, force, read) {
  if (!force && feed.state === "updated" && Date.now() - feed.at < interval) return false;
  try {
    const readings = await read();
    if (!Object.keys(readings).length) throw new Error("Empty vacancy feed");
    feed.readings = readings;
    feed.at = Date.now();
    feed.state = "updated";
    return true;
  } catch (error) {
    feed.state = "failed";
    logError(url, error.message);
    return false;
  }
}

async function loadVacancy(force) {
  await restoreVacancy();
  const { carparks, meters } = S.vacancyFeeds;
  if (!S.online) {
    S.vac = { ...carparks.readings, ...meters.readings };
    return;
  }
  const changes = await Promise.all([
    refreshVacancyFeed(carparks, FEEDS.vacancy, REFRESH.vacancy, force, async () => {
      const data = await fetchJSON(FEEDS.vacancy, { quiet: true });
      if (!Array.isArray(data?.results)) throw new Error("Invalid car park vacancy response");
      return C.normalizeVacancy(data.results);
    }),
    Object.keys(S.meters.index).length && refreshVacancyFeed(meters, FEEDS.meterOcc, REFRESH.meterVac, force, async () => {
      const { csv, modified } = await fetchBody(FEEDS.meterOcc, async response => ({
        csv: await response.text(), modified: Date.parse(response.headers.get("last-modified")),
      }), { quiet: true });
      // A successful download can still be an old file. Don't refresh old
      // counts just because this phone downloaded the same file again.
      const now = Date.now();
      if (!Number.isFinite(modified)) throw new Error("Meter file timestamp missing");
      if (modified > now + 60000) throw new Error("Meter file timestamp is in the future");
      if (meters.sourceAt != null && modified < meters.sourceAt) throw new Error("Older meter file");
      const readings = C.meterReadings(csv, S.meters.index, Math.min(modified, now));
      if (!Object.values(readings).some(r => r.privateCar?.hasSpace != null)) throw new Error("No active meter readings");
      meters.sourceAt = modified;
      return readings;
    }),
  ]);
  S.vac = { ...carparks.readings, ...meters.readings };
  if (changes.some(Boolean)) {
    await IDB.set("vac", { vac: S.vac, receivedAt: { carparks: carparks.at, meters: meters.at }, meterSourceAt: meters.sourceAt });
  }
}

async function refresh(force = false) {
  if (S.busy) return; S.busy = true;
  const all = force === "all";   // "all" re-fetches the big info/meter files too; true = live counts only
  if (!S.online && S.carparks.length) { S.busy = false; S.now = Date.now(); rerank(); render(); return; }
  if (!S.carparks.length) S.phase = "loading";
  render();
  try {
    loadPatterns().then(got => { if (got) render(); });   // a bonus: never hold the list for it, but do show it when it lands
    await Promise.all([loadStatic(), loadInfo(all)]);
    rebuildCarParks(); rerank(); render();
    await loadMeters(all);
    rebuildCarParks();
    await loadVacancy(!!force);
  } finally {
    S.busy = false; S.now = Date.now();
    S.phase = S.carparks.length ? "loaded" : (S.lastError ? "failed" : "loaded");
    rerank(); render(); checkWatches();
  }
}

// ------------------------------------------------------------ ranking ----
function rerank() {
  S.now = Date.now();
  const records = S.carparks.map(cp => ({ cp, vac: C.vacancyFor(S.vac, cp) }));
  const ctx = { origin: originPoint(), now: S.now, vehicle: vehicle(), visits: S.visits, isPH: C.isPublicHoliday(S.now, S.holidays), holidays: S.holidays,
    stayMinutes: S.sort === "lowestCost" && stayCosts() ? S.stay : null };
  S.all = C.rank(records, ctx, S.sort);
  S.ranked = ctx.origin ? C.applyFilter(S.filter, S.all) : [];
}
function planningFilter() {
  const v = vehicle();
  const rate = Math.min(S.filter.maxHourlyRateHKD ?? Infinity, v?.maxHourlyRateHKD ?? Infinity);
  return { ...S.filter, vehicleType: v?.type || S.filter.vehicleType,
    requiresListedCharger: !!v?.needsEVCharging, maxHourlyRateHKD: Number.isFinite(rate) ? rate : null };
}
const recommended = () => {
  const filter = planningFilter();
  return S.ranked.find(r => C.isParkingOption?.(r, filter)) || null;
};
const mapItems = () => originPoint() ? S.ranked : C.applyFilter({ ...S.filter, maxDistanceMetres: null }, S.all);
const rec = (id) => S.all.find(r => r.id === id) || null;
function alternatives(id, n = 2) {
  const target = rec(id); if (!target) return [];
  return C.parkingAlternatives?.(target, S.all, planningFilter(), n) || [];
}
function emptyReason() {
  if (S.ranked.length) return null;
  if (!S.carparks.length) return S.lastError ? "offline" : (S.phase === "loading" ? "loading" : "feedEmpty");
  if (outsideHK()) return "outsideHK";
  if (!originPoint() && S.origin.type === "current") return S.geo.status === "denied" ? "denied" : "noLocation";
  if (S.filter.onlyCompatible && C.filterActiveCount(S.filter) === 1) return "noCompatible";
  if (C.bandOf(S.filter) !== "all" && C.applyFilter(C.applyBand(S.filter, "all"), S.all).length) return "outOfBand";
  return "noMatches";
}
function feedStatusText(feed) {
  if (feed === S.vacancyFeeds.meters && feed.state === "updated" && S.online &&
      feed.sourceAt != null && S.now - feed.sourceAt > C.FRESH.live) {
    const minutes = Math.floor((S.now - feed.sourceAt) / 60000);
    return L_(`Source ${minutes} min old`, `來源於 ${minutes} 分鐘前更新`);
  }
  if (feed.at == null) {
    return feed.state === "failed" ? L_("Update failed", "更新失敗")
      : feed.state === "cached" ? L_("Cached data", "快取資料") : L_("No data yet", "未有資料");
  }
  const s = Math.max(0, Math.round((S.now - feed.at) / 1000));
  const age = s < 60 ? `${s} ${L_("sec ago", "秒前")}`
    : s < 3600 ? `${Math.floor(s / 60)} ${L_("min ago", "分鐘前")}`
    : `${Math.floor(s / 3600)} ${L_("h ago", "小時前")}`;
  const label = feed.state === "failed" ? L_("Update failed · last received", "更新失敗 · 上次收到資料")
    : feed.state === "cached" || !S.online ? L_("Cached", "快取資料") : L_("Updated", "更新於");
  return `${label} ${age}`;
}

function vacancyStatusHTML() {
  const line = (key, name) => `<span data-feed-status="${key}">${esc(name)} · ${esc(feedStatusText(S.vacancyFeeds[key]))}</span>`;
  return `<div class="feed-status">${line("carparks", L_("Car parks", "停車場"))}${line("meters", L_("Meters", "咪錶"))}</div>`;
}

// ------------------------------------------------------------- render ----


function entranceLabel(cp) {
  const confidence = C.entranceConfidence?.(cp);
  if (confidence === "street") return "";
  if (confidence === "verified") return L_("Verified entrance", "已核實車輛入口");
  if (cp.entranceGuide) return L_("Published entrance street", "已公佈入口街道");
  if (confidence === "mapped" && C.hasEntrance(cp)) return L_("Mapped entrance", "地圖標示入口");
  return L_("Location approximate", "位置為約略");
}

function navLabel(cp) {
  if (cp.kind === "onStreetMeter") return L_("Navigate to the bays", "導航去咪錶位");
  if (C.entranceConfidence?.(cp) === "verified") return L_("Navigate to verified entrance", "導航去已核實入口");
  if (C.hasEntrance(cp)) return L_("Navigate to mapped entrance", "導航去地圖標示入口");
  return L_("Navigate to approximate location", "導航去約略位置");
}

function badge(r, large = false) {
  const lv = r.level, c = r.reading?.count;
  const head = (lv === "available" || lv === "limited") ? (c ?? "✓") : lv === "full" ? L_("Full", "爆滿") : "—";
  const cap = lv === "available" ? (c == null ? L_("available", "有位") : L_(c === 1 ? "space" : "spaces", "個位")) : lv === "limited" ? L_(c == null ? "limited" : "left", c == null ? "少量" : "剩餘") : lv === "full" ? L_("no spaces", "冇位") : L_("no live data", "冇即時資料");
  return `<div class="badge${large ? " large" : ""} lv-${lv}"><b>${esc(head)}</b><small>${esc(cap)}</small></div>`;
}
function freshHTML(r) { return `<span class="fresh ${r.fresh}"><i aria-hidden="true"></i>${esc(C.freshnessText(r.fresh, r.reading?.updatedAt, S.now, S.lang))}</span>`; }
function cardHTML(r, extra = "") {
  const cp = r.cp, fav = S.favs.some(f => f.id === cp.id);
  const tags = [];
  if (cp.kind === "onStreetMeter") tags.push(`<span class="tag">${icon("parking", 15)} ${esc(L_(`Street meters · ${cp.bayCount} bays`, `路邊咪錶 · ${cp.bayCount} 個位`))}</span>`);
  else if (r.fit.kind !== "notConfirmed" || cp.height.metres != null) tags.push(`<span class="tag ${r.fit.kind === "fits" ? "ok" : r.fit.kind === "tight" ? "warn" : r.fit.kind === "doesNotFit" ? "full" : ""}">${icon("heightFits", 15)} ${esc(C.heightText(cp.height, S.lang))}</span>`);
  if (r.stay) tags.push(`<span class="tag ${r.stay.tooLong ? "warn" : ""}">${esc(C.stayText(r.stay, S.stay, S.lang))}</span>`);   // Cheapest: the whole stay
  else if (r.estHourly != null) tags.push(`<span class="tag rate">${esc(fmtHourly(r.estHourly, r.hourlyIsEstimate))}</span>`);
  const v = vehicle(), ev = C.evAvailability?.(cp, v?.type || "privateCar", r.reading, S.now);
  if (ev) {
    const vacancy = ev.free == null ? L_("EV vacancy unknown", "電動車空位不詳")
      : L_(`${ev.free} EV ${ev.free === 1 ? "bay" : "bays"} vacant`, `電動車空位 ${ev.free} 個`);
    const tag = `<span class="tag${ev.free === 0 ? " full" : ""}" data-ev-tag>${icon("evCharging", 15)} ${esc(vacancy)}</span>`;
    if (S.filter.evCharging || v?.needsEVCharging) tags.unshift(tag); else tags.push(tag);
  }
  if (cp.isMall) tags.push(`<span class="tag">${icon("mallParking", 15)} ${esc(L_("Mall", "商場"))}</span>`);
  const vc = visitCount(cp.id);
  if (vc) tags.push(`<span class="tag ok">${icon("parking", 15)} ${esc(vc >= 2 ? L_(`Parked ${vc}×`, `泊過 ${vc} 次`) : L_("Parked before", "泊過"))}</span>`);
  if (C.isInfoOnly(cp)) tags.push(`<span class="tag">${icon("info", 15)} ${esc(L_("Info only", "只有資料"))}</span>`);
  const ptag = C.patternTag(pat(cp.id), S.lang); if (ptag) tags.push(`<span class="tag hist">${icon("chart", 15)} ${esc(ptag)}</span>`);
  if (r.isOpen === false) tags.push(`<span class="tag full">${esc(L_("Closed", "閂咗"))}</span>`);
  if (r.isOpen && extra === "rec") tags.push(`<span class="tag">${icon("openNow", 15)} ${esc(L_("Open now", "開放中"))}</span>`);
  const entrance = entranceLabel(cp);
  if (entrance) tags.push(`<span class="tag">${icon("pin",15)} ${esc(entrance)}</span>`);
  return `<button class="card ${extra}" data-cp="${esc(cp.id)}">
    <div class="card-top"><div class="card-name"><h2>${fav ? icon("star", 16) : ""}${esc(T_(cp.name))}</h2><p>${esc(T_(cp.address))}</p>
      <div class="meta">${r.dist != null ? `<span title="${esc(L_("Straight-line distance", "直線距離"))}">${icon("navigate",14)} ${esc(C.fmtDist(r.dist, S.lang))}</span>` : ""}${freshHTML(r)}</div></div>${badge(r)}</div>
    <div class="tags">${tags.join("")}</div></button>`;
}
const fmtHourly = (hkd, est) => { const v = Number.isInteger(hkd) ? `$${hkd}` : `$${hkd.toFixed(1)}`; const b = L_(`${v}/hr`, `${v}/小時`); return est ? L_(`${b} est.`, `約 ${b}`) : b; };

// Only the controls on the active screen open the shared sheet. A draft
// lives outside the panels so a feed update never commits or loses edits.
function filterBar() {
  const band = C.bandOf(S.filter), zone = C.DISTANCE_BANDS.find(b => b.id === band);
  const n = C.filterActiveCount(S.filter) - (band !== "all" ? 1 : 0);
  const sort = C.SORT_CHOICES.find(s => s.id === S.sort);
  const title = S.sort === "bestMatch" ? T_(C.SORT_LABEL.bestMatch) : sort ? T_(sort.label)
    : S.sort === "highestClearance" ? L_("Clearance", "限高") : L_("Latest", "最新");
  const label = band === "all" || !zone ? L_("Distance", "距離") : T_(zone.short);
  const control = (id, active, content) =>
    `<button class="refine-button${active ? " selected" : ""}" data-refine="${id}" aria-haspopup="dialog" aria-controls="refine">${content}</button>`;
  return `<div class="refine-bar">
    ${control("filters", n, icon("sliders", 17) + esc(L_("Filters", "篩選")) + (n ? `<b>${n}</b>` : ""))}
    ${control("sort", S.sort !== "bestMatch", esc(title) + icon("chevron", 15))}
    ${control("distance", band !== "all", esc(label) + icon("chevron", 15))}
  </div>`;
}

let refinement;
const refine = document.createElement("dialog");
refine.id = "refine";
refine.setAttribute("aria-labelledby", "refine-title");
document.body.append(refine);
function showRefinement(group) {
  refinement = { group, filter: S.filter, sort: S.sort, stay: S.stay };
  const radio = (key, value, text) => `<button role="radio" data-${key}="${value}">${esc(text)}</button>`;
  const section = (title, cls, contents, role = "radiogroup") => `<section class="${cls}"><h3>${esc(title)}</h3>
    <div role="${role}" aria-label="${esc(title)}">${contents}</div></section>`;
  const options = {
    sort: section(L_("Sort by", "排序"), "sort-options", C.SORTS.map(id =>
      radio("sort", id, T_(C.SORT_LABEL[id]))).join("")) +
      section(L_("Length of stay", "停泊時間"), "stay-options", C.STAY_CHOICES.map(m =>
        radio("stay", m, L_(`${m / 60} h`, `${m / 60}小時`))).join("")),
    distance: section(L_("Within", "距離範圍"), "radius-options", C.DISTANCE_BANDS.map(b =>
      `<button role="radio" data-band="${b.id}" aria-label="${esc(T_(b.label))}">${esc(T_(b.short))}</button>`).join("")),
    filters: section(L_("Parking options", "泊車選項"), "chip-options", C.FILTER_TILES.map(id => {
      const c = C.CHIPS.find(x => x.id === id);
      const name = id === "streetMeters" ? L_("Include meters", "包括咪錶") : T_(c.label);
      return `<button data-chip="${id}">${icon(id === "streetMeters" ? "parking" : id, 17)}${esc(name)}</button>`;
    }).join(""), "group"),
  };
  const order = [group, ...Object.keys(options).filter(key => key !== group)];
  refine.innerHTML = `<div class="refine-head"><h2 id="refine-title">${esc(L_("Sort & filter", "排序及篩選"))}</h2>
    <button id="refine-cancel" aria-label="${esc(L_("Cancel", "取消"))}" autofocus>${icon("close")}</button></div>
    <div class="refine-body">${order.map(k => options[k]).join("")}<p id="refine-district" class="note"></p></div>
    <div class="refine-foot"><button id="refine-clear">${esc(L_("Reset all", "全部重設"))}</button>
    <button class="primary" id="refine-apply">${esc(L_("Apply", "套用"))}</button></div>`;
  syncRefinement();
  refine.showModal();
}

function syncRefinement() {
  const { filter, sort, stay } = refinement;
  const district = C.DISTRICTS.find(d => d.id === filter.districts?.[0]);
  $("refine-district").textContent = district ? L_("District · ", "地區 · ") + T_(district.name) : "";
  refine.querySelector(".stay-options").hidden = sort !== "lowestCost" || !stayCosts();
  for (const [key, value] of Object.entries({ sort, stay, band: C.bandOf(filter) })) {
    for (const btn of refine.querySelectorAll(`[data-${key}]`)) {
      const selected = btn.dataset[key] === String(value);
      btn.setAttribute("aria-checked", String(selected));
      btn.tabIndex = selected ? 0 : -1;
    }
  }
  for (const btn of refine.querySelectorAll("[data-chip]")) {
    btn.setAttribute("aria-pressed", C.chipIsOn(btn.dataset.chip, filter, sort));
  }
}

refine.addEventListener("click", e => {
  const btn = e.target.closest("button");
  if (!btn) {
    if (e.target === refine && e.clientY < refine.getBoundingClientRect().top) refine.close();
    return;
  }
  const d = refinement, { chip, band, sort, stay } = btn.dataset;
  if (btn.id === "refine-cancel") return refine.close();
  if (btn.id === "refine-apply") {
    for (const key of ["filter", "sort", "stay"]) { S[key] = d[key]; save(key); }
    rerank(); render(); refine.close();
    return;
  }
  if (btn.id === "refine-clear") {
    d.filter = { ...C.DEFAULT_FILTER(), vehicleType: S.filter.vehicleType };
    d.sort = "bestMatch"; d.stay = 120;
  }
  if (chip) {
    const change = C.applyChip(chip, d.filter, d.sort, !C.chipIsOn(chip, d.filter, d.sort));
    d.filter = change.f; d.sort = change.sort;
  }
  if (band) d.filter = C.applyBand(d.filter, band);
  if (sort) d.sort = sort;
  if (stay) d.stay = Number(stay);
  syncRefinement();
});
refine.addEventListener("keydown", e => {
  const step = { ArrowDown: 1, ArrowUp: -1, ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (!step || e.target.getAttribute("role") !== "radio") return;
  e.preventDefault();
  const buttons = [...e.target.parentNode.children];
  const next = buttons[(buttons.indexOf(e.target) + step + buttons.length) % buttons.length];
  next.click(); next.focus();
});
refine.addEventListener("close", () => {
  document.querySelector(`.panel.on [data-refine="${refinement.group}"]`)?.focus({ preventScroll: true });
  refinement = null;
});

function plannerButton(r, purpose, style = "secondary") {
  const name = T_(r.cp.name);
  const label = purpose === "primary" ? navLabel(r.cp) : L_("Navigate to backup", "導航去後備停車場");
  return `<button class="${style}" data-planner-action="${purpose}" data-nav="${esc(r.id)}"
    aria-label="${esc(`${label} · ${name}`)}">${icon("navigate",17)} ${esc(label)}</button>`;
}

function backupHTML(backup) {
  if (!backup) return `<p class="note backup-note">${esc(L_("No confirmed backup matches your filters.", "暫時冇符合篩選條件嘅已確認後備車位。"))}</p>`;
  return `<section id="parking-backup" class="parking-backup" aria-labelledby="backup-title">
    <h2 class="sect" id="backup-title">${esc(L_("Backup parking", "後備停車場"))}</h2>
    ${cardHTML(backup)}${plannerButton(backup, "backup")}
  </section>`;
}

// The planned comparison has its own prices and estimates. Live rankings and
// navigation below it continue to use today's current vacancy readings.
const currentTrip = () => Trip.activeTrip(S.trip, Date.now());
const hkt = (ms) => new Intl.DateTimeFormat(S.lang === "en" ? "en-HK" : "zh-HK", {
  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Asia/Hong_Kong",
}).format(ms);
const hkd = (value) => `HK$${Number.isInteger(value) ? value : value.toFixed(2).replace(/0$/, "")}`;

async function editTrip() {
  const saved = currentTrip();
  const start = Math.ceil(Date.now() / 60e3) * 60e3;
  let values = {
    arrival: Trip.hkDateTimeInput(saved?.arrival >= start ? saved.arrival : start),
    departure: Trip.hkDateTimeInput(saved?.arrival >= start ? saved.departure : start + 2 * 3600e3),
  };
  let message = L_("Prices use Hong Kong time.", "以香港時間計算車費。");
  for (;;) {
    values = await dialog({ title: L_("Plan a stay", "計劃泊車"), text: message, ok: L_("Compare", "比較"),
      fields: [
        { id: "arrival", type: "datetime-local", label: L_("Arrival (Hong Kong time)", "到達（香港時間）"), value: values.arrival },
        { id: "departure", type: "datetime-local", label: L_("Departure (Hong Kong time)", "離開（香港時間）"), value: values.departure },
      ],
    });
    if (!values) return;
    const trip = Trip.parseTrip(values.arrival, values.departure, Date.now());
    if (!trip.error) {
      S.trip = trip;
      S.tripLimit = 5;
      save("trip");
      render();
      $("trip-comparison")?.focus();
      return;
    }
    message = {
      invalid: L_("Enter a valid arrival and departure time.", "請輸入有效嘅到達同離開時間。"),
      order: L_("Departure must be after arrival.", "離開時間要遲過到達時間。"),
      past: L_("Choose an arrival time from now onward.", "請選擇而家或之後到達。"),
      length: L_("Choose a stay of up to seven days.", "請選擇最長七日嘅泊車時間。"),
    }[trip.error];
  }
}

function tripControlHTML(trip) {
  if (!stayCosts() || !trip) return "";
  return `<div class="trip-controls">
    <p class="note">${esc(`${hkt(trip.arrival)} → ${hkt(trip.departure)} · ${L_("Hong Kong time", "香港時間")}`)}</p>
    <button class="quiet" data-act="clearTrip">${esc(L_("Clear plan", "清除計劃"))}</button>
  </div>`;
}

function quotePrice(quote) {
  if (quote.base?.tooLong) return L_(`Maximum stay ${quote.base.maxStay} min`, `最多泊 ${quote.base.maxStay} 分鐘`);
  if (!quote.base) return L_("Price unavailable", "未有收費資料");
  return hkd(quote.base.total);
}

function quoteNotes(quote) {
  const notes = [];
  if (!quote.holidayCalendarKnown && quote.base && !quote.base.tooLong) notes.push(L_("Holiday rates may differ.", "假期收費可能唔同。"));
  if (quote.arrivalOpen === false) notes.push(L_("Closed at planned arrival.", "預計到達時已關閉。"));
  if (quote.arrivalOpen == null) notes.push(L_("Opening hours unconfirmed.", "開放時間未確認。"));
  if (quote.arrivalOpen !== false && quote.exitOpen === false) notes.push(L_("Check whether exit is possible at your departure time.", "請確認預計離開時間可否駛出。"));
  return notes.map(note => `<p class="note">${esc(note)}</p>`).join("");
}

function tripOffersHTML(cp, trip, expanded = false) {
  const offers = parkingOffers(cp, S.static?.curated, trip.arrival, trip.departure, Date.now(), S.holidays)
    .filter(offer => offer.status !== "outside-window");
  if (!offers.length) return "";
  return `<details class="trip-offers" data-trip-offers ${expanded ? "open" : ""}>
    <summary>${esc(L_("Conditional mall offers", "有條件商場泊車優惠"))}</summary>
    ${offers.map(offer => `<div class="trip-offer">
      <p><strong>${esc(T_(offer.title))}</strong></p>
      <p class="note">${esc(L_(`Recorded allowance · up to ${offer.freeMinutes} min free`, `優惠紀錄 · 最多免費 ${offer.freeMinutes} 分鐘`))}</p>
      <p class="note">${esc(T_(offer.terms))}</p>
      <p class="note">${esc(offer.status === "check-current-terms" ? L_("Check current terms before relying on this offer.", "使用前請確認最新條款。")
        : L_("Spending, payment and redemption conditions apply.", "須符合消費、付款及換領條件。"))}</p>
      <p class="note"><a href="${esc(offer.sourceURL)}" target="_blank" rel="noopener noreferrer">${esc(L_("Operator terms", "營辦商條款"))}</a>
        · ${esc(L_(`Checked ${offer.checkedOn}`, `核對日期 ${offer.checkedOn}`))}
        · ${esc(offer.validThrough ? L_(`Expires ${offer.validThrough}`, `到期日 ${offer.validThrough}`) : L_("Expiry unspecified", "未有到期日"))}</p>
    </div>`).join("")}
  </details>`;
}

// Load just the planned arrival hour. Keep this separate from the legacy
// chart cache, which stores undated rolling averages rather than observations.
const arrivalHistory = new Map();
async function loadArrivalHistory(trip) {
  const now = Date.now();
  if (trip.arrival < now || trip.arrival - now > HISTORY.horizon * 86400e3 ||
      dayStatus(C.hkDate(trip.arrival), S.holidays) !== "normal") return;
  const key = C.sliceFor(trip.arrival), previous = arrivalHistory.get(key);
  if (previous?.pending || (previous && now - previous.at < (previous.failed ? 1 : 5) * 60e3)) return;
  arrivalHistory.set(key, { ...previous, pending: true, at: now });
  const opts = { quiet: true, retries: 0 };
  try {
    // Reuse the chart index on first open. A missing hour in a valid index
    // means zero dated observations. An interrupted download cannot tell us that.
    const index = await (!previous && S.patterns.ids.length
      ? { version: 1, ids: S.patterns.ids, slices: S.patterns.have && [...S.patterns.have] }
      : fetchJSON("data/patterns/index.json", opts));
    const ids = index?.version === 1 && Array.isArray(index.ids) ? index.ids : undefined;
    const missing = Array.isArray(index?.slices) && !index.slices.includes(key);
    const slice = ids && !missing ? await fetchJSON(`data/patterns/${key}.json`, opts) : undefined;
    arrivalHistory.set(key, { ids, slice, missing, at: Date.now() });
  } catch {
    arrivalHistory.set(key, { failed: true, at: Date.now() });
  } finally {
    const active = currentTrip();
    if (active && C.sliceFor(active.arrival) === key) render();
  }
}

function arrivalPresentation(cp, trip) {
  const now = Date.now(), history = arrivalHistory.get(C.sliceFor(trip.arrival));
  if (trip.arrival < now) return { state: "past", message: L_("The planned arrival time has passed.", "已過預計到達時間。") };
  const reading = arrivalEstimate(cp.id, { ids: history?.ids, slice: history?.slice, missing: history?.missing,
    arrival: trip.arrival, now, holidays: S.holidays, vehicleType: vehicle()?.type || "privateCar", altIds: cp.altIds });
  if (reading.kind === "insufficient") {
    if (history?.pending && !history.slice) return { state: "loading", message: L_("Checking arrival history…", "查緊過往到達時段紀錄…") };
    if (history?.failed) return { state: "error", message: L_("Could not load arrival history. Check your connection.", "未能載入到達時段嘅紀錄。請檢查網絡連線。") };
  }
  // The first V3 module did not retain partial counts. Never turn its
  // generic unavailable result into a misleading zero.
  return { state: reading.confidence ? "ready" : reading.reason || reading.kind,
    message: arrivalText(reading, S.lang), progress: Forecast.arrivalProgress?.(reading, S.lang) };
}

function arrivalRequirementsHTML(trip) {
  const slot = `${DAY_TABS()[C.dayType(trip.arrival)]} ${hourSpan(C.hourOf(trip.arrival))}`;
  return `<p class="note" data-arrival-requirements><b>${esc(slot)} ${L_("HKT", "香港時間")}</b> · ${esc(L_(
    `Each location needs ${HISTORY.minimum} matching days in the past ${HISTORY.days} days, excluding today and public holidays. At least one must be within the last ${HISTORY.recent} days.`,
    `每個地點要有過去 ${HISTORY.days} 日內最少 ${HISTORY.minimum} 日同類時段嘅紀錄，唔計今日同公眾假期。當中最少一日要喺最近 ${HISTORY.recent} 日內。`))}</p>`;
}

function arrivalEstimateHTML({ state, message, progress }) {
  const label = state === "ready" ? L_("Historical estimate", "過往紀錄估算") : L_("Arrival history", "到達時段紀錄");
  return `<p class="note arrival-estimate" data-arrival-estimate data-arrival-state="${esc(state)}"><b>${esc(label)}</b> · ${progress ? `<strong data-arrival-progress>${esc(progress)}</strong> · ` : ""}${esc(message)}</p>`;
}

function tripComparisonHTML(trip) {
  if (!trip || !stayCosts()) return "";
  const o = originPoint();
  const station = activeStation();
  const expanded = new Set([...document.querySelectorAll("#trip-comparison [data-trip-offers][open]")]
    .map(item => item.closest("[data-trip-park]")?.dataset.tripPark));
  const filter = planningFilter();
  if (station) {
    filter.includeMeters = false;
    filter.maxDistanceMetres = Math.min(filter.maxDistanceMetres ?? Infinity, STATION_RADIUS_METRES);
  }
  const options = o ? Trip.plannedQuotes(S.all, trip, { filter, holidays: S.holidays }) : [];
  if (options.length) loadArrivalHistory(trip);
  const shown = options.slice(0, S.tripLimit).map(item => ({ ...item, history: arrivalPresentation(item.row.cp, trip) }));
  const unavailable = shown[0]?.history;
  const sharedHistory = unavailable && shown.every(({ history }) => !history.progress && history.state !== "ready" && history.message === unavailable.message);
  const body = !o ? `<p class="note">${esc(L_("Choose a destination or allow location to compare nearby prices.", "請選擇目的地或允許定位，比較附近收費。"))}</p>`
    : !options.length ? `<p class="note">${esc(L_("No car parks match the filters and planned arrival.", "冇停車場符合篩選條件同預計到達時間。"))}</p>`
      : shown.map(({ row, quote, history }) => `<article class="trip-option" data-trip-park="${esc(row.id)}">
        <div class="trip-option-head"><button class="trip-place" data-cp="${esc(row.id)}">${esc(T_(row.cp.name))}</button>
          <strong data-trip-price>${esc(quotePrice(quote))}</strong></div>
        ${row.dist != null ? `<p class="note">${esc(C.fmtDist(row.dist, S.lang))} · ${esc(L_("straight line", "直線"))}</p>` : ""}
        ${quoteNotes(quote)}
        ${sharedHistory ? "" : arrivalEstimateHTML(history)}
        ${tripOffersHTML(row.cp, trip, expanded.has(row.id))}
      </article>`).join("");
  return `<section class="section trip-comparison" id="trip-comparison" tabindex="-1" aria-labelledby="trip-comparison-title">
    <h2 id="trip-comparison-title">${esc(L_("Compare stay costs", "比較泊車收費"))}</h2>
    <p class="note">${esc(L_("Standard estimates for the whole stay. Live filters use current readings.", "全段泊車時間嘅標準收費估算。即時篩選使用目前數據。"))}</p>
    ${shown.some(({ history }) => history.progress) ? arrivalRequirementsHTML(trip) : ""}
    ${station ? `<p class="note">${esc(L_("Car parks within 1 km of the station.", "車站 1 公里內嘅停車場。"))}</p>` : ""}
    ${sharedHistory ? arrivalEstimateHTML(unavailable) : ""}
    ${body}
    ${options.length > S.tripLimit ? `<button class="more" data-act="moreTrip">${esc(L_("Show more stay prices", "睇多啲泊車收費"))}</button>` : ""}
  </section>`;
}

function detailTripHTML(cp) {
  const trip = currentTrip();
  if (!trip || !stayCosts()) return "";
  const quote = Trip.stayQuote(cp, trip, S.holidays);
  loadArrivalHistory(trip);
  const history = arrivalPresentation(cp, trip);
  return `<div class="detail-trip"><p><b>${esc(L_("Planned stay", "已計劃泊車"))}</b> · ${esc(quotePrice(quote))}</p>
    <p class="note">${esc(`${hkt(trip.arrival)} → ${hkt(trip.departure)} · ${L_("standard estimate, Hong Kong time", "標準收費估算，香港時間")}`)}</p>
    ${quoteNotes(quote)}${history.progress ? arrivalRequirementsHTML(trip) : ""}${arrivalEstimateHTML(history)}${tripOffersHTML(cp, trip, !!$("sheet").querySelector("[data-detail-trip] [data-trip-offers][open]"))}</div>`;
}

const tripControls = (node) => [...(node?.querySelectorAll("button, summary, a") || [])];

function homeHeader(trip) {
  const place = S.origin.type === "place", station = activeStation();
  const location = place ? L_("Destination", "目的地") : originPoint() ? L_("Current location", "目前位置") : L_("Hong Kong", "香港");
  const rideLabel = station ? L_("Change station", "轉車站") : L_("Park & Ride", "泊車轉乘");
  return `<header class="harbour">
    <div class="brand-row">
      <div class="brand"><span aria-hidden="true">P</span>Car Park HK</div>
      <button data-tab="more" class="version-link" aria-label="${esc(L_("App health and version", "應用程式狀態及版本"))} ${RELEASE}"><span>${RELEASE}${icon("right", 12)}</span></button>
    </div>
    <h1 id="h-find">${esc(L_("Find parking", "搵車位"))}</h1>
    <div class="origin">${icon("pin", 15)}<span>${esc(location)}</span></div>
    <div class="destination">
      <button class="searchbox" id="open-search">${icon("search", 22)}${place
        ? `<span class="val">${esc(originLabel())}</span>`
        : `<span class="ph">${esc(L_("Where are you going?", "你去邊度？"))}</span>`}</button>
      <button id="use-loc" aria-label="${esc(L_("Use current location", "用而家位置"))}">${icon("locate", 22)}</button>
    </div>
  </header>
  <div class="shortcuts">
    <button id="find-now"><span>${icon("radar", 23)}</span>${esc(L_("Find now", "即刻搵位"))}</button>
    <button id="open-stations" aria-label="${esc(rideLabel + L_(", park near an MTR station", "，港鐵站附近泊車"))}"><span>${icon("train", 23)}</span>${esc(rideLabel)}</button>
    ${stayCosts() ? `<button data-act="editTrip"><span>${icon("calendar", 22)}</span>${esc(trip ? L_("Edit stay", "修改泊車") : L_("Plan a stay", "計劃泊車"))}</button>` : ""}
  </div>
  ${filterBar()}
  ${stationPanelHTML()}
  ${tripControlHTML(trip)}`;
}

// One compact timestamp when both downloads are current. Stale, missing and
// offline reports always show the two feeds separately.
let feedExpanded = false;
function feedSummary() {
  const feeds = Object.values(S.vacancyFeeds);
  const oldest = Math.min(...feeds.map(f => Math.min(f.sourceAt ?? Infinity, f.at || 0)));
  const healthy = S.online && feeds.every(f => f.state === "updated") && S.now - oldest <= C.FRESH.live;
  const minutes = Math.floor(Math.max(0, S.now - oldest) / 60000);
  const age = minutes < 1 ? L_("Updated just now", "剛剛更新") : L_(`Updated ${minutes} min ago`, `${minutes} 分鐘前更新`);
  return `<div class="feed-summary">
    ${healthy ? `<button id="feed-summary" aria-controls="feed-times" aria-expanded="${feedExpanded}"><i></i>${esc(age)}${icon("chevron", 13)}</button>` : ""}
    <div id="feed-times" ${healthy && !feedExpanded ? "hidden" : ""}>${vacancyStatusHTML()}</div>
  </div>`;
}


// Count, distance, freshness and past visits are already visible on the card.
function recommendationNotes(r) {
  const shown = ["available", "limited", "nearby", "atLocation", "live", "open", "parkOften", "parkedBefore"];
  const extra = r.reasons.filter(([key]) => !shown.includes(key)).map(reason => C.reasonText(reason, S.lang)).filter(Boolean);
  return extra.length ? `<p class="reasons">${esc(extra.join(" · "))}</p>` : "";
}

function renderFind() {
  const el = $("panel-find");
  const reason = emptyReason(), r0 = recommended();
  const backup = r0 ? alternatives(r0.id, 1)[0] : null;
  const active = document.activeElement;
  const action = el.contains(active) ? active.dataset.plannerAction : null;
  const backupCard = active.closest("#parking-backup") && active.dataset.cp;
  const priorTripRow = active.closest("[data-trip-park]");
  const tripFocus = tripControls(priorTripRow).indexOf(active);
  const trip = currentTrip();
  let body = "";
  const offlineBar = !S.online ? `<div class="offline-bar" role="status">${icon("network",17)} ${esc(L_("You're offline. Showing the last data received; counts may be out of date.", "你而家離線。顯示最後收到嘅資料，數字可能已過時。"))}</div>` : "";
  if (reason === "loading") body = `<div class="state"><div class="loading-ring" aria-hidden="true"></div><p>${esc(L_("Loading live car park data…", "載入緊即時車位資料…"))}</p></div>`;
  else if (reason) body = emptyStateHTML(reason);
  else {
    const place = S.origin.type === "place" ? S.origin.place : null;
    const nearest = Math.min(...S.all.map(r => r.dist ?? Infinity));
    if (place && place.kind === "maps" && nearest > 250) body += `<p class="note">ⓘ ${esc(L_(`${place.title} itself does not publish parking data. Nearest listed car parks:`, `${place.title} 本身冇提供泊車資料，以下係最近有資料嘅停車場：`))}</p>`;
    // A filter left on (Malls, a district, Meters off) can hide the spaces right
    // next to you. Say so, with a button that switches off just those filters.
    const hid = C.hiddenNearer ? C.hiddenNearer(S.filter, S.all, S.ranked) : null;
    if (hid) { const names = [...new Set(hid.keys.map(k => T_(C.FILTER_NAME[k] || C.lt("other filters", "其他篩選"))))].join(L_(", ", "、")), d = C.fmtDist(hid.nearest, S.lang);
      body += `<div class="hidden-near" role="status"><span>ⓘ ${esc(L_(`${hid.count} nearer place${hid.count > 1 ? "s" : ""} with spaces (closest ${d}) hidden by: ${names}`, `有 ${hid.count} 個更近又有位嘅地方（最近 ${d}）被篩選隱藏：${names}`))}</span><button data-unhide="${esc(hid.keys.join(","))}">${esc(L_("Show them", "顯示"))}</button></div>`; }
    if (r0) body += `<div class="result-heading"><h2 id="parking-recommendation" tabindex="-1">${icon("spark", 19)}${esc(L_("Top pick", "而家最推薦"))}</h2>${feedSummary()}</div>
      <section class="top-pick" aria-labelledby="parking-recommendation">${cardHTML(r0, "rec")}
      ${recommendationNotes(r0)}
      <div class="row2">${plannerButton(r0, "primary", "primary")}<button class="secondary" data-cp="${esc(r0.id)}">${esc(L_("Details", "詳情"))}${icon("right", 15)}</button></div></section>
      ${backupHTML(backup)}`;
    else body += `<p class="note">${esc(L_("No confirmed spaces match your filters.", "暫時冇符合篩選條件嘅已確認空位。"))}</p>`;
    const others = S.ranked.filter(r => r.id !== r0?.id && r.id !== backup?.id);
    const here = others.filter(r => r.dist != null && r.dist <= 250).sort((a, b) => a.dist - b.dist).slice(0, 3);
    if (here.length) body += `<div class="sect"><span>${icon("pin", 16)} ${esc(L_("Right here (within 250 m)", "就喺呢度（250 米內）"))}</span></div>${here.map(r => cardHTML(r)).join("")}`;
    const rest = others.filter(r => !here.includes(r));
    body += `<div class="sect"><span>${esc(L_(`Nearby, ranked by ${T_(C.SORT_LABEL[S.sort]).toLowerCase()}`, `附近 · 按${T_(C.SORT_LABEL[S.sort])}排序`))}</span><small>${rest.length}</small></div>`;
    body += rest.slice(0, S.limit || 20).map(r => cardHTML(r)).join("");
    if (rest.length > (S.limit || 20)) body += `<button class="more" id="more">${esc(L_(`Show ${Math.min(20, rest.length - (S.limit || 20))} more`, `睇多 ${Math.min(20, rest.length - (S.limit || 20))} 個`))}</button>`;
  }
  el.innerHTML = `${homeHeader(trip)}
    ${r0 ? "" : feedSummary()}
    ${offlineBar}${S.directoryFallback ? `<p class="note">${esc(L_("Using the saved car park directory. Check posted rates.", "使用已儲存嘅停車場名錄，收費請以現場為準。"))}</p>` : ""}${tripComparisonHTML(trip)}${body}
    <footer class="attr">${esc(L_("Live data: Transport Department via DATA.GOV.HK · Map © Lands Department (CSDI) · Other car parks © OpenStreetMap contributors · Distances are straight-line, not driving distance · Estimates only, verify on site.", "即時資料：運輸署（資料一線通）· 地圖 © 地政總署（空間數據共享平台）· 其他停車場 © OpenStreetMap 貢獻者 · 距離為直線而非行車距離 · 只供參考，以現場為準。"))}</footer>`;
  if (action || backupCard) {
    const selector = action
      ? `[data-planner-action="${CSS.escape(action)}"][data-nav="${CSS.escape(active.dataset.nav)}"]`
      : `#parking-backup [data-cp="${CSS.escape(backupCard)}"]`;
    const replacement = el.querySelector(selector);
    (replacement || $("parking-recommendation") || $("find-now")).focus({ preventScroll: true });
  } else if (tripFocus >= 0 || active.id === "trip-comparison") {
    const row = priorTripRow && el.querySelector(`[data-trip-park="${CSS.escape(priorTripRow.dataset.tripPark)}"]`);
    (tripControls(row)[tripFocus] || $("trip-comparison") || $("find-now")).focus({ preventScroll: true });
  }
}

function emptyStateHTML(reason) {
  const st = (ic, h, p, btn, act) => `<div class="card"><div class="state"><div class="ic" aria-hidden="true">${icon(ic,34)}</div><h3>${esc(h)}</h3><p>${esc(p)}</p>${btn ? `<button class="primary" data-act="${act}">${esc(btn)}</button>` : ""}</div></div>`;
  switch (reason) {
    case "outsideHK": return st("map", L_("You're outside Hong Kong", "你唔喺香港"), L_("This app covers Hong Kong car parks only. Search a Hong Kong destination to plan ahead.", "呢個 app 只涵蓋香港停車場。可以搜尋香港目的地預先計劃。"), L_("Search a destination", "搜尋目的地"), "search");
    case "denied": return st("pin", L_("Location not available", "攞唔到位置"), L_("Location is off for this app. Search a destination, or allow location in your browser settings.", "定位已關閉。可以搜尋目的地，或者喺瀏覽器設定允許定位。"), L_("Search a destination", "搜尋目的地"), "search");
    case "noLocation": return S.onboarded ? st("pin", L_("Where are you?", "你喺邊？"), L_("Allow location to see car parks near you, or search a destination.", "允許定位以顯示附近車位，或者搜尋目的地。"), L_("Allow location", "允許定位"), "locate")
      : `<div class="card"><div class="state"><div class="ic" aria-hidden="true">${icon("locate",34)}</div><h3>${esc(L_("Find spaces near you", "搵附近車位"))}</h3><p>${esc(L_("The app asks for your location to rank car parks by distance. It is used only while the app is open and never leaves this phone.", "app 會要求定位，用嚟按距離排列停車場。只會喺開啟時使用，唔會離開呢部手機。"))}</p><button class="primary" data-act="locate">${esc(L_("Allow location", "允許定位"))}</button><p style="margin:10px 0 0"><button data-act="search" style="color:var(--accent);font-weight:600;min-height:44px">${esc(L_("Search a destination instead", "改為搜尋目的地"))}</button></p></div></div>`;
    case "offline": return st("network", L_("Can't reach the parking feed", "連唔到車位資料"), L_("Check your connection and try again. Nothing is cached yet.", "請檢查網絡再試。暫時未有快取資料。"), L_("Try again", "再試一次"), "retry");
    case "feedEmpty": return st("parking", L_("No car parks in the feed", "資料庫暫時冇停車場"), L_("The government feed returned nothing. Try again in a minute.", "政府資料暫時冇內容，請稍後再試。"), L_("Try again", "再試一次"), "retry");
    case "outOfBand": { const lbl = T_(C.DISTANCE_BANDS.find(b => b.id === C.bandOf(S.filter))?.label || C.lt("", "")), others = C.filterActiveCount(S.filter) - 1;
      return st("navigate", L_("Nothing within this distance", "呢個距離內冇車位"), L_(`No car park ${lbl.toLowerCase()}${others > 0 ? ` matches your other ${others === 1 ? "filter" : `${others} filters`}` : ""}. Pick a wider distance.`, `${lbl}冇${others > 0 ? `符合另外 ${others} 個篩選嘅` : ""}停車場，請揀遠一點。`), L_("Any distance", "不限距離"), "clearBand"); }
    case "noCompatible": return st("vehicle", L_("Nothing compatible nearby", "附近冇啱你車嘅車位"), L_("No car park here confirms it fits your vehicle. Show all and check the height yourself?", "附近冇停車場確認啱你架車，可以顯示全部再自己核對限高。"), L_("Show all", "顯示全部"), "resetFilters");
    default: { const n = C.filterActiveCount(S.filter); return st("sliders", L_("No car parks match", "冇符合嘅停車場"), n ? L_(`${n} filters are on. Loosen them or widen the distance.`, `開咗 ${n} 個篩選，試下放寬或者加大範圍。`) : L_("Nothing within range. Try a destination.", "範圍內冇車位，試下搜尋目的地。"), n ? L_("Clear filters", "清除篩選") : null, "resetFilters"); }
  }
}

// ------------------------------------------------------------- detail ----
let sheetFor = null, miniMap = null;

function detailAlternativesHTML(r) {
  const hasSpaces = r.level !== "full" && r.level !== "unknown";
  if (hasSpaces && recommended()?.id !== r.id) return "";
  const alts = alternatives(r.id, hasSpaces ? 1 : 2);
  if (!alts.length) return "";
  const title = hasSpaces ? L_("Backup parking", "後備停車場")
    : r.level === "full" ? L_("This car park is full. Nearby alternatives:", "呢個停車場爆滿，附近另有：")
      : L_("No live data here. Nearby with spaces:", "呢度冇即時資料，附近有位嘅：");
  return `<div class="sect"><span>${esc(title)}</span></div>${alts.map(a =>
    `<div class="detail-alternative">${cardHTML(a)}${plannerButton(a, "alternative")}</div>`).join("")}`;
}

function entranceDetailsHTML(cp) {
  const kind = C.entranceConfidence?.(cp) || (cp.kind === "onStreetMeter" ? "street" : "approximate");
  const title = entranceLabel(cp);
  const guide = cp.entranceGuide;
  let explanation = L_("The pin marks the car park’s location. Follow vehicle entrance signs when you arrive.", "圖釘標示停車場大約位置。到達後請留意車輛入口指示。");
  if (kind === "street") {
    explanation = L_("The pin marks the middle of the street section. Bays run along the kerb.", "圖釘標示路段中間，泊位沿路邊分佈。");
  } else if (kind === "verified") {
    explanation = L_("The navigation pin marks the published vehicle entrance.", "導航圖釘標示已公佈嘅車輛入口。");
  } else if (cp.entrance?.candidateCount > 1) {
    explanation = L_("Several entrances are mapped nearby. Navigation points to the car park’s approximate location.", "附近有幾個地圖標示入口。導航會帶你去停車場嘅約略位置。");
  } else if (kind === "mapped" && !guide) {
    explanation = L_("The map shows a possible vehicle entrance. Check the posted signs before entering.", "地圖顯示可能嘅車輛入口。駛入前請留意現場指示。");
  }
  return `<div class="entrance-info" data-entrance-confidence="${kind}">
    ${title ? `<p><strong>${esc(title)}</strong>${guide ? ` · ${esc(T_(guide.street))}` : ""}</p>` : ""}
    <p class="note">${esc(explanation)}</p>
    ${guide && !C.isEmptyLT(guide.note) ? `<p class="note">${esc(T_(guide.note))}</p>` : ""}
    ${!guide && kind === "mapped" && C.hasEntrance(cp) && !C.isEmptyLT(cp.entrance.note) ? `<p class="note">${esc(T_(cp.entrance.note))}</p>` : ""}
    ${guide?.clearance != null ? `<p class="note">${esc(L_(`Entrance clearance ${guide.clearance} m`, `入口限高 ${guide.clearance} 米`))}</p>` : ""}
    ${guide ? `<p class="note"><a href="${esc(guide.sourceURL)}" target="_blank" rel="noopener noreferrer">${esc(L_("Entrance source", "入口資料來源"))}</a> · ${esc(L_(`Checked ${guide.checkedOn}`, `核對日期 ${guide.checkedOn}`))}</p>`
      : kind === "mapped" ? `<p class="note">${esc(T_(C.SOURCE_ATTRIBUTION[cp.entrance.source]))}</p>` : ""}
    ${guide && C.factsStale(guide.checkedOn, S.now) ? `<p class="note">${esc(L_("Entrance last checked over six months ago. Confirm before driving.", "入口資料上次核對已逾六個月。出發前請先確認。"))}</p>` : ""}
  </div>`;
}

function detailAvailabilityHTML(r) {
  const { cp } = r;
  const type = vehicle()?.type || "privateCar";
  const ev = C.evAvailability?.(cp, type, r.reading, S.now);
  const types = C.VEHICLE_TYPES.filter(k => r.rec.vac?.[k] || (cp.capacity?.[k]?.total ?? 0) > 0);
  const vehicles = types.map(k => {
    const reading = r.rec.vac?.[k];
    const cap = cp.capacity?.[k]?.total;
    const total = cap ? `<small style="color:var(--ink-soft)">${esc(L_(`of ${cap}`, `／${cap}`))}</small>` : "";
    return `<div class="dl"><div><dt>${esc(T_(C.VEHICLE_NAME[k]))}</dt><dd style="display:flex;justify-content:flex-end;align-items:center;gap:10px">${total}${badge({ level: C.level(reading, S.now), reading })}</dd></div></div>`;
  }).join("") || (C.isInfoOnly(cp) ? "" : `<p class="note">${esc(L_("No live vacancy feed for this car park.", "呢個停車場冇即時空位資料。"))}</p>`);
  if (!ev) return vehicles;
  const age = C.evAgeText(ev, S.now, S.lang);
  return vehicles + `<div data-ev-details>
    <h4>${icon("evCharging", 16)} ${esc(L_("EV parking", "電動車泊位"))} · ${esc(T_(C.VEHICLE_NAME[type]))}</h4>
    <dl class="dl">
      <div><dt>${esc(L_("Listed bays", "列出泊位"))}</dt><dd data-ev-bays>${esc(ev.bays ?? L_("Not reported", "未有資料"))}</dd></div>
      <div><dt>${esc(L_("Vacant bays", "空置泊位"))}</dt><dd><b data-ev-free>${esc(ev.free ?? L_("Unknown", "不詳"))}</b>${age ? `<small data-ev-age class="fresh ${ev.fresh}"> · ${esc(age)}</small>` : ""}</dd></div>
      <div><dt>${esc(L_("Charger", "充電器"))}</dt><dd data-ev-charger>${esc(ev.chargerListed ? L_("Listed", "已列出") : L_("Not listed", "未列出"))}</dd></div>
    </dl>
    <p class="note" data-ev-status>${esc(T_(C.CHARGER_STATUS_NOTE))}</p>
  </div>`;
}

function detailOpenStatus(r) {
  if (r.isOpen === true) return L_("Open now", "開放中");
  if (r.isOpen === false) return L_("Closed now", "已關閉");
  return L_("Hours not confirmed", "開放時間未確認");
}

function updateDetailAvailability() {
  const sheet = $("sheet"), r = sheetFor && rec(sheetFor);
  if (!r || sheet.hidden) return;
  const focused = document.activeElement, scroll = sheet.scrollTop;
  const focusedAlternative = focused.closest("[data-detail-alternatives]") && (focused.dataset.cp || focused.dataset.nav);
  const tripFocus = tripControls(sheet.querySelector("[data-detail-trip]")).indexOf(focused);
  const parts = [
    ["freshness", freshHTML(r)],
    ["badge", badge(r, true)],
    ["availability", detailAvailabilityHTML(r)],
    ["alternatives", detailAlternativesHTML(r)],
    ["open-status", esc(detailOpenStatus(r))],
    ["trip", detailTripHTML(r.cp)],
  ];
  for (const [key, html] of parts) {
    const element = sheet.querySelector(`[data-detail-${key}]`);
    if (element && element.innerHTML !== html) element.innerHTML = html;
  }
  if (focusedAlternative && !focused.isConnected) {
    const attr = focused.dataset.nav ? "data-nav" : "data-cp";
    const replacement = sheet.querySelector(`[data-detail-alternatives] [${attr}="${CSS.escape(focusedAlternative)}"]`);
    (replacement || sheet.querySelector("[data-close]")).focus({ preventScroll: true });
  } else if (tripFocus >= 0 && !focused.isConnected) {
    const replacement = tripControls(sheet.querySelector("[data-detail-trip]"))[tripFocus];
    (replacement || sheet.querySelector("[data-close]")).focus({ preventScroll: true });
  }
  sheet.scrollTop = scroll;
}

function openDetail(id) {
  const r = rec(id); if (!r) return;
  if (miniMap) { miniMap.remove(); miniMap = null; }
  sheetFor = id;
  if (chartFor !== id) { chartFor = id; chartDay = null; chartHour = null; }   // each car park opens on today
  const cp = r.cp, v = vehicle(), fav = S.favs.some(f => f.id === id);
  const other = (lt) => { const a = S.lang === "en" ? lt.tc : lt.en; return a && a !== T_(lt) ? `<p class="sub">${esc(a)}</p>` : ""; };
  const fee = cp.fees?.[v?.type || "privateCar"] || cp.fees?.privateCar;
  const facts = [];
  facts.push([L_("Status", "狀態"), `<span data-detail-open-status>${esc(detailOpenStatus(r))}</span>`, true]);
  if (cp.openingHours.length) facts.push([L_("Hours", "開放時間"), cp.openingHours.map(w => C.windowText(w, S.lang)).join("\n")]);
  if (cp.operatorName) facts.push([L_("Operator", "營運商"), T_(cp.operatorName)]);
  facts.push([L_("Height limit", "限高"), cp.kind === "onStreetMeter" ? L_("On-street, no height limit", "路邊，冇高度限制") : C.heightText(cp.height, S.lang) + (cp.height.note ? "\n" + cp.height.note : "")]);
  if (cp.carParkType) facts.push([L_("Type", "類型"), cp.carParkType + (cp.nature ? " · " + cp.nature : "")]);
  if (cp.facilities.length) facts.push([L_("Facilities", "設施"), cp.facilities.map(f => ({ evCharger: L_("EV charging", "電動車充電"), disabilities: L_("Accessible parking", "傷健人士車位"), unloading: L_("Loading / unloading", "上落貨"), washing: L_("Car wash", "洗車") })[f] || f).join(", ")]);
  if (cp.paymentMethods.length) facts.push([L_("Payment", "付款方式"), cp.paymentMethods.join(", ")]);
  if (cp.infoNote && !C.isInfoOnly(cp)) facts.push([L_("Notes", "備註"), T_(cp.infoNote)]);
  const d = C.districtById(cp.district); if (d) facts.push([L_("District", "地區"), T_(d.name) + " · " + T_(C.REGIONS[d.region])]);
  if (cp.contact) facts.push([L_("Phone", "電話"), `<a href="tel:${esc(cp.contact.replace(/[^0-9+]/g, ""))}">${esc(cp.contact)}</a>`, true]);
  if (cp.website) facts.push([L_("Website", "網站"), `<a href="${esc(cp.website)}" target="_blank" rel="noopener">${esc(cp.website.replace(/^https?:\/\//, "").split("/")[0])}</a>`, true]);
  const adv = v ? C.sizeAdvice(v, S.lang) : null;

  $("sheet").innerHTML = `
    <div class="sheet-head"><span class="grab"></span><button class="quiet" data-close>${esc(L_("Close", "關閉"))}</button><h2>${esc(T_(cp.name))}</h2><button class="quiet" data-share="${esc(id)}" aria-label="${esc(L_("Share", "分享"))}">${icon("share", 21)}</button></div>
    <div class="card-top"><div class="card-name"><h1>${esc(T_(cp.name))}</h1>${other(cp.name)}<p class="sub">${esc(T_(cp.address))}</p>${other(cp.address)}
      <div class="meta"><span data-detail-freshness>${freshHTML(r)}</span>${r.dist != null ? `<span>${icon("navigate", 13)} ${esc(C.fmtDist(r.dist, S.lang))} · ${esc(L_("straight line", "直線"))}</span>` : ""}</div></div><div data-detail-badge>${badge(r, true)}</div></div>
    <div style="height:12px"></div>
    <button class="primary" data-nav="${esc(id)}">${icon("navigate", 19)} ${esc(navLabel(cp))}</button>
    <div class="row2" style="margin-top:8px"><button class="secondary" data-fav="${esc(id)}" aria-pressed="${fav}">${icon("star", 18)} ${esc(fav ? L_("Saved", "已儲存") : L_("Save", "儲存"))}</button><button class="secondary" data-park="${esc(id)}">${icon("parking", 18)} ${esc(L_("I parked here", "我泊咗喺度"))}</button></div>
    <p style="text-align:center;margin:10px 0 0"><button data-report="${esc(id)}" style="color:var(--accent);font-weight:600;min-height:40px">${icon("flag", 16)} ${esc(L_("Report an issue", "報告問題"))}</button></p>
    <div data-detail-alternatives>${detailAlternativesHTML(r)}</div>
    <div class="section"><h3>${icon("vehicle", 18)} ${esc(L_("Availability by vehicle", "各類車位空置"))}</h3>
      ${C.isInfoOnly(cp) ? `<p class="note">${esc(L_("This operator does not publish live availability. The location and facts here come from OpenStreetMap and the operator's own page; check signage on arrival.", "呢個營運商冇公開即時空位。位置同資料來自 OpenStreetMap 及營運商網頁，到場請留意指示牌。"))}</p>${cp.infoNote ? `<p class="note">${esc(T_(cp.infoNote))}</p>` : ""}` : ""}
      ${cp.kind === "onStreetMeter" ? `<p class="note">${esc(L_(`${cp.bayCount} metered bays along this section. The count is bays whose sensor reports vacant; pay at the meter or by the HKeMeter app.`, `呢段路共 ${cp.bayCount} 個咪錶位。數字係感應器報「吉」嘅泊位數，可喺咪錶或 HKeMeter app 付款。`))}</p>` : ""}
      <div data-detail-availability>${detailAvailabilityHTML(r)}</div>
    </div>
    ${(() => { const p = pat(id), v = C.patternVerdict(p);
      // Only car parks the hourly history records (those with a live feed) get the section.
      if (!v && !(S.patterns.ids.length ? S.patterns.ids.includes(id) : !C.isInfoOnly(cp))) return "";
      const later = v ? C.betterLater(p, patLater(id), S.lang) : null;
      return `<div class="section"><h3>${icon("chart", 18)} ${esc(L_("Typical day", "平時嘅一日"))}</h3>
        ${v ? `<p class="hist-line ${esc(v.kind)}">${esc(C.patternText(p, S.lang))}</p>` : ""}
        ${later ? `<p class="hist-later">${icon("history", 15)} ${esc(later)}</p>` : ""}
        <div id="daychart">${dayChartHTML(id)}</div>
        <p class="note">${esc(L_(`From readings taken over the past weeks. A guide, not a promise — the live count above is what is true now.`, `根據過往幾星期嘅紀錄。只係參考，唔係保證，上面嘅即時數字先係現況。`))}</p></div>`; })()}
    <div class="section"><h3>${icon("heightFits", 18)} ${esc(L_("Will my vehicle fit?", "我架車入唔入到？"))}</h3>
      ${v ? `<div style="display:flex;justify-content:space-between;gap:10px"><b>${esc(v.nickname)}</b><span style="color:var(--ink-soft)">${esc(C.dimensionsText(v) || "")}</span></div><p class="fit ${r.fit.kind}">${esc(C.fitText(r.fit, S.lang))}</p>
        ${r.fit.kind === "doesNotFit" ? `<p class="note" style="color:var(--full)">${esc(L_("Do not enter. The posted clearance is lower than your vehicle.", "唔好入。標示限高低過你架車。"))}</p>` : ""}
        ${r.fit.kind === "notConfirmed" ? `<p class="note">${esc(v.heightMetres ? L_("The feed does not confirm a height for this car park. Check the sign at the entrance.", "資料未有確認限高，請留意入口標示。") : L_("Add your vehicle height in Vehicle to check.", "喺「車輛」加入車高就可以核對。"))}</p>` : ""}
        ${adv ? `<p class="advice ${adv.level}">${icon("heightFits", 16)} ${esc(adv.text)}</p>` : ""}
        ${r.supports === false ? `<p class="note" style="color:var(--warn)">${esc(L_("No spaces listed for this vehicle type.", "未列出呢類車嘅車位。"))}</p>` : ""}`
        : `<p class="note">${esc(L_("Add a vehicle profile to check height and spaces for your vehicle type.", "加入車輛資料就可以核對限高同車位類別。"))}</p><p>${esc(C.heightText(cp.height, S.lang))}</p>`}
    </div>
    <div class="section"><h3>${icon("pin", 18)} ${esc(L_("Entrance", "入口"))}</h3>${entranceDetailsHTML(cp)}<div class="minimap" id="minimap"></div>
    </div>
    <div class="section"><h3>${icon("info", 18)} ${esc(L_("Details", "詳細"))}</h3><dl class="dl">${facts.map(([k, val, html]) => `<div><dt>${esc(k)}</dt><dd>${html ? val : esc(val)}</dd></div>`).join("")}</dl>
      ${cp.photoURL ? `<img src="${esc(cp.photoURL)}" alt="" loading="lazy" style="width:100%;height:140px;object-fit:cover;border-radius:10px;margin-top:10px">` : ""}</div>
    <div class="section"><h3>${icon("fee", 18)} ${esc(L_("Fees", "收費"))}</h3><div data-detail-trip>${detailTripHTML(cp)}</div>${stayTableHTML(cp)}${feesHTML(fee)}<p class="note">${esc(L_("Fees vary and change. Confirm at the entrance before parking.", "收費或有變動，泊車前請以入口標示為準。"))}</p></div>
    <div class="section"><h3>${icon("check", 18)} ${esc(L_("Data sources", "資料來源"))}</h3>${cp.sources.map(s => `<p class="note">${icon(C.providesLive(s) ? "activity" : "document", 15)} ${esc(T_(C.SOURCE_ATTRIBUTION[s] || C.lt(s, s)))}</p>`).join("")}
      ${cp.factsProvenance ? `<p class="note">${esc(L_("Height, fees and hours as published by ", "限高、收費及時間由 "))}${esc(T_(cp.factsProvenance.publisher))}${cp.factsProvenance.checkedOn ? esc(L_(`, checked ${cp.factsProvenance.checkedOn}`, `公佈，核對日期 ${cp.factsProvenance.checkedOn}`)) : ""}${C.factsStale(cp.factsProvenance.checkedOn, S.now) ? `<span style="color:var(--warn)"> ${icon("warning", 15)} ${esc(L_("checked over 6 months ago, verify on site", "核對已超過六個月，請以現場為準"))}</span>` : ""}${cp.factsProvenance.sourceURL ? ` · <a href="${esc(cp.factsProvenance.sourceURL)}" target="_blank" rel="noopener">${esc(new URL(cp.factsProvenance.sourceURL).hostname)}</a>` : ""}</p>` : ""}
      ${cp.isEnriched ? `<p class="note">${esc(L_("Live availability, fees and facilities are operator-provided through the government feed.", "空位、收費同設施由營運商經政府平台提供。"))}</p>` : ""}</div>`;
  $("sheet").hidden = false; requestAnimationFrame(() => { $("sheet").classList.add("on"); $("scrim").classList.add("on"); }); focusSheet();
  $("sheet").scrollTop = 0;
  showDayChart(id);
  const mapElement = $("minimap");
  setTimeout(() => {
    if (sheetFor !== id || !mapElement.isConnected || miniMap) return;
    const p = C.navPoint(cp);
    miniMap = L.map(mapElement, { zoomControl: false, attributionControl: true, dragging: false, scrollWheelZoom: false, touchZoom: false, doubleClickZoom: false }).setView([p.lat, p.lng], 17);
    miniMap.attributionControl.setPrefix(false); addBaseLayers(miniMap);
    L.circleMarker([cp.lat, cp.lng], { radius: 7, color: "#fff", weight: 2, fillColor: "#6b7379", fillOpacity: 1 }).addTo(miniMap);
    if (cp.entrance && C.hasEntrance(cp)) L.circleMarker([p.lat, p.lng], { radius: 8, color: "#fff", weight: 2, fillColor: "#1f70eb", fillOpacity: 1 }).addTo(miniMap);
  }, 60);
  location.hash = "#cp/" + encodeURIComponent(id);
}
// What parking here from now costs, for each stay length: worked out from the
// rates below (time of day, weekday or holiday, first-hours prices, day and
// night flat rates). "About" when read from the operator's text.
function stayTableHTML(cp) {
  if (!stayCosts()) return "";
  const rows = C.STAY_CHOICES.map(m => [m, C.stayCost(cp, S.now, m, S.holidays)]).filter(([, c]) => c);
  if (!rows.length) return "";
  return `<p class="note" style="margin-top:0">${esc(L_("If you park now:", "如果而家泊："))}</p><div class="staycost">${rows.map(([m, c]) => `<div class="${c.tooLong ? "warn" : m === S.stay ? "on" : ""}"><small>${esc(L_(`${m / 60} h`, `${m / 60} 小時`))}</small><b>${c.tooLong ? esc(L_(`max ${c.maxStay >= 60 ? c.maxStay / 60 + " h" : c.maxStay + " min"}`, `最多 ${c.maxStay >= 60 ? c.maxStay / 60 + " 小時" : c.maxStay + " 分鐘"}`)) : `${c.estimate ? esc(L_("~", "約")) : ""}$${Number.isInteger(c.total) ? c.total : c.total.toFixed(1)}`}</b>${c.flat ? `<small>${esc(T_(C.FLAT_NAME[c.flat] || C.lt("", "")))}</small>` : ""}</div>`).join("")}</div>`;
}
function feesHTML(fee) {
  if (!fee || C.feeIsEmpty(fee)) return `<p class="note">${esc(L_("No fee information in the feed. Check the sign at the entrance.", "資料未有收費資料，請留意入口標示。"))}</p>`;
  const kind = { dayPark: L_("Day parking", "日泊"), nightPark: L_("Night parking", "夜泊"), twentyFourHours: L_("24-hour", "24 小時"), monthly: L_("Monthly", "月租"), other: L_("Flat rate", "定額") };
  let h = fee.hourly.map(r => `<div class="dl"><div><dt>${esc(C.windowText(r.window, S.lang))}<br><small>${esc(C.weekdaysText(r.window, S.lang))}</small></dt><dd style="text-align:right"><b>$${r.price}${r.unitMinutes === 30 ? L_("/30 min", "/半小時") : L_("/hr", "/小時")}${r.isEstimate ? L_(" est.", "（估計）") : ""}</b>${r.remark ? `<br><small style="color:var(--ink-soft)">${esc(r.remark)}</small>` : ""}</dd></div></div>`).join("");
  h += fee.flat.map(r => `<div class="dl"><div><dt>${esc(kind[r.kind] || r.kind)}${r.window ? `<br><small>${esc(C.windowText(r.window, S.lang))}</small>` : ""}</dt><dd style="text-align:right"><b>$${r.price}</b></dd></div></div>`).join("");
  h += fee.privileges.map(p => `<p class="note">${icon("tag", 16)} ${esc(p)}</p>`).join("");
  if (fee.note) h += `<p class="details-text" style="font-size:14px">${esc(fee.note)}</p>`;
  return h;
}
function closeSheet() {
  const sheet = $("sheet"), closing = sheet.firstElementChild;
  sheet.classList.remove("on"); $("scrim").classList.remove("on");
  setTimeout(() => {
    // A second tap can open another detail before the exit animation ends.
    if (sheet.firstElementChild !== closing) return;
    sheet.hidden = true;
    if (miniMap) { miniMap.remove(); miniMap = null; }
  }, 220);
  sheetFor = null;
  if (sheetOpener && document.contains(sheetOpener)) sheetOpener.focus({ preventScroll: true });
  sheetOpener = null;
  if (location.hash.startsWith("#cp/")) history.replaceState(null, "", "#" + S.tab);
}

// ---------------------------------------------------------- actions ------
function navigateTo(id) {
  const r = rec(id); if (!r) return; const p = C.navPoint(r.cp), name = T_(r.cp.name);
  noteRecent(r.cp); setHeading(id, r.cp.name); arrivalAsked = false;
  const url = S.navApp === "google" ? `https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lng}&travelmode=driving`
    : S.navApp === "waze" ? `https://waze.com/ul?ll=${p.lat},${p.lng}&navigate=yes`
    : `https://maps.apple.com/?daddr=${p.lat},${p.lng}&dirflg=d&q=${encodeURIComponent(name)}`;
  window.open(url, "_blank", "noopener");
}

function navigateToParkingOption(id) {
  rerank();
  const r = rec(id);
  if (!r || !C.isParkingOption?.(r, planningFilter())) {
    render();
    toast(L_("Parking availability changed. Check the updated options.", "空位資料有變。請睇更新咗嘅選擇。"));
    return;
  }
  navigateTo(id);
}
function noteVisit(id) { const v = S.visits[id] || { n: 0, lastAt: null }; S.visits[id] = { n: v.n + 1, lastAt: Date.now() }; save("visits"); }
const visitCount = (id) => S.visits[id]?.n || 0;

// When you tap Navigate we remember where you were going. If the phone then
// reaches that car park while the app is open, offer to start the session
// instead of making you find the button. Asked once, then forgotten.
const HEADING_RADIUS_M = 150, HEADING_TTL = 3 * 3600e3;
function setHeading(id, name) { S.heading = { id, name, at: Date.now() }; save("heading"); }
function clearHeading() { if (S.heading) { S.heading = null; save("heading"); } }
async function checkArrival() {
  const h = S.heading; if (!h || S.session || arrivalAsked) return;
  if (Date.now() - h.at > HEADING_TTL) { clearHeading(); return; }
  const me = S.fixed || (S.geo.status === "ok" ? S.geo.pos : null), r = rec(h.id); if (!me || !r) return;
  if (C.distM(me, C.navPoint(r.cp)) > HEADING_RADIUS_M) return;
  arrivalAsked = true; clearHeading();
  await parkingDialog(h.id, "arrival");
}
let arrivalAsked = false;
function noteRecent(cp) { S.recents = [{ id: cp.id, name: cp.name, at: Date.now() }, ...S.recents.filter(x => x.id !== cp.id)].slice(0, 20); save("recents"); }
function toggleFav(id) { const r = rec(id); if (!r) return; if (S.favs.some(f => f.id === id)) { S.favs = S.favs.filter(f => f.id !== id); toast(L_("Removed from saved", "已由常用移除")); } else { S.favs.push({ id, name: r.cp.name, pinned: false, watch: false, at: Date.now() }); toast(L_("Saved", "已加入常用")); } save("favs"); }
async function shareCP(id) { const r = rec(id); if (!r) return; const p = C.navPoint(r.cp); const text = `${T_(r.cp.name)}\n${T_(r.cp.address)}\nhttps://maps.apple.com/?daddr=${p.lat},${p.lng}&dirflg=d`;
  if (navigator.share) { try { await navigator.share({ title: T_(r.cp.name), text }); } catch {} } else { try { await navigator.clipboard.writeText(text); toast(L_("Copied", "已複製")); } catch {} } }
let reminderTimer = null, savingSession = false;
// A second tab can replace the session while a dialog is open. Serialize the
// localStorage + IndexedDB changes and reject stale confirmations.
let persistedSession = JSON.stringify(S.session);
const sessionLock = fn => navigator.locks?.request ? navigator.locks.request("carparkhk-session", fn) : fn();
function persistSession(session) {
  if (!LS.set("session", session)) return false;
  persistedSession = JSON.stringify(session);
  return true;
}
function syncParkingSession() {
  const current = LS.get("session", null);
  if (JSON.stringify(current) === persistedSession) return false;
  persistedSession = JSON.stringify(current);
  S.session = current;
  S.lastSession = LS.get("lastSession", null);
  scheduleReminder();
  if (S.tab === "saved") renderSaved();
  return true;
}
window.addEventListener("storage", e => {
  if (e.key === "chk_session" || e.key === null) sessionLock(syncParkingSession);
});
async function changeParkingSession(expected, change) {
  if (savingSession) return;
  savingSession = true;
  try {
    await sessionLock(async () => {
      if (syncParkingSession() || S.session !== expected) {
        toast(L_("Parking changed in another tab. Check Saved.", "另一分頁已修改泊車紀錄，請查看已儲存。"));
        return;
      }
      await change();
    });
  } finally { savingSession = false; }
}

// Decode and re-encode locally. The saved JPEG carries no original file name,
// GPS coordinates or other camera metadata. Only the active session has a photo.
async function parkingPhoto(file) {
  if (file.size > 20 * 1024 * 1024 || !/^image\/(jpeg|png|webp|heic|heif)$/.test(file.type)) return null;
  const src = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = src;
    await img.decode();
    const scale = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.82));
  } catch { return null; }
  finally { URL.revokeObjectURL(src); }
}

async function removeParkingPhoto() {
  if (!S.session?.hasPhoto) return true;
  if (!await IDB.removePhoto(S.session.startedAt)) {
    toast(L_("Could not delete the photo. Check browser storage and retry.", "未能刪除相片，請檢查瀏覽器儲存設定後再試。"));
    return false;
  }
  S.session.hasPhoto = false;
  persistSession(S.session);
  return true;
}

async function parkingDialog(id, mode = "start") {
  if (savingSession) return;
  const editing = mode === "edit", arrival = mode === "arrival";
  const old = S.session, cp = rec(id)?.cp;
  if (editing ? !old : !cp) return;
  const fields = [
    { id: "floor", label: L_("Floor or zone", "樓層或區域"), value: editing ? old.floor : "", placeholder: "P2" },
    { id: "bay", label: L_("Bay number", "車位號碼"), value: editing ? old.bay : "", placeholder: "B12" },
    { id: "entrance", label: L_("Entrance or landmark", "入口或地標"), value: editing ? old.entrance : "", placeholder: L_("Blue lift near exit A", "A 出口旁藍色升降機") },
    { id: "photo", type: "file", label: editing && old.hasPhoto ? L_("Replace photo (optional)", "更換相片（可選）") : L_("Parking photo (optional)", "泊車相片（可選）") },
  ];
  if (!editing) fields.push({
    id: "hrs", label: L_("Remind me 10 min before paid time ends", "收費時間完結前 10 分鐘提醒"),
    type: "select", value: "0", options: [["0", L_("No reminder", "唔提醒")], ...[1, 2, 3, 4, 8].map(n =>
      [String(n), L_(`${n} hour${n === 1 ? "" : "s"} paid`, `已付 ${n} 小時`)])],
  });
  const replacing = old && !editing;
  const v = await dialog({
    title: editing ? L_("Edit parking spot", "修改泊車位置") : replacing ? L_("Replace active session?", "取代現有泊車紀錄？")
      : arrival ? L_("Did you park here?", "泊咗喺度？") : L_("I parked here", "我泊咗喺度"),
    text: [T_(editing ? old.name : cp.name) + L_(".", "。"),
      replacing && L_("Starting over clears the current spot and photo.", "重新開始會清除現有位置同相片。"),
      L_("Optional details stay on this device until you end parking.", "以下資料可留空，只會存喺呢部機，結束泊車時清除。"),
      !editing && L_("Reminders work only while the app is open.", "只限 app 開啟時提醒。")].filter(Boolean).join(" "),
    fields, ok: editing ? L_("Save", "儲存") : replacing ? L_("Replace", "取代") : L_("Start", "開始"),
    cancel: arrival ? L_("Not here", "唔喺度") : undefined, danger: !!replacing,
  });
  if (!v) return;
  await changeParkingSession(old, async () => {
    const startedAt = Date.now();
    if (replacing && !await removeParkingPhoto()) return;
    if (!editing) {
      const type = vehicle()?.type || "privateCar";
      // Pin the entry rates so a later feed or vehicle change does not reprice a stay.
      const fee = type === "privateCar" && cp.fees?.privateCar;
      S.session = { id, name: cp.name, lat: cp.lat, lng: cp.lng, startedAt, vehicleType: type,
        rateCard: fee ? { fees: { privateCar: fee }, sources: cp.sources } : null,
        reminderAt: Number(v.hrs) > 0 ? startedAt + Number(v.hrs) * 3600e3 - 600e3 : null };
      clearHeading(); scheduleReminder(); noteRecent(cp); noteVisit(id);
    }
    const s = S.session;
    s.floor = v.floor.trim().slice(0, 80);
    s.bay = v.bay.trim().slice(0, 80);
    s.entrance = v.entrance.trim().slice(0, 240);
    s.revision = (s.revision || 0) + 1;
    const saved = persistSession(s);
    let message = editing ? L_("Parking spot updated", "已更新泊車位置") : L_("Parking session started", "已開始泊車紀錄");
    if (!saved) message = L_("Session only in this tab. Check browser storage.", "本次泊車紀錄只喺呢個分頁保留，請檢查儲存設定。");
    else if (v.photo) {
      const blob = await parkingPhoto(v.photo);
      // Reserve the reference first. A quota failure must not leave a photo
      // outside the session's delete path. A failed replacement keeps the old one.
      const linked = blob && (s.hasPhoto || persistSession({ ...s, hasPhoto: true }));
      if (linked && await IDB.set("parkingPhoto", { startedAt: s.startedAt, blob })) s.hasPhoto = true;
      else {
        if (linked && !s.hasPhoto) persistSession(s);
        message = L_("Could not save parking photo. Try a smaller JPEG or check browser storage.", "未能儲存泊車相片，請試用較細嘅 JPEG 或檢查瀏覽器儲存設定。");
      }
    }
    if (!$("sheet").hidden) closeSheet();
    setTab("saved");
    toast(message);
  });
}

async function endSession() {
  if (!S.session || !await removeParkingPhoto()) return;
  const { id, name, startedAt } = S.session;
  S.lastSession = { id, name, startedAt, endedAt: Date.now() };
  S.session = null; persistSession(null); save("lastSession");
  clearTimeout(reminderTimer);
}
function scheduleReminder() {
  clearTimeout(reminderTimer); if (!S.session?.reminderAt) return;
  const fire = () => { const n = T_(S.session.name); toast(L_(`Parking at ${n} ends soon`, `${n} 嘅泊車時段快完`)); if ("Notification" in window && Notification.permission === "granted") new Notification(L_("Parking time is nearly up", "泊車時間快到"), { body: n }); };
  const delay = S.session.reminderAt - Date.now(); if (delay <= 0) return; reminderTimer = setTimeout(fire, Math.min(delay, 2 ** 31 - 1));
  if ("Notification" in window && Notification.permission === "default") Notification.requestPermission().catch(() => {});
}
function checkWatches() {
  if (!S.alerts || !("Notification" in window) || Notification.permission !== "granted") return;
  for (const f of S.favs.filter(f => f.watch)) { const r = rec(f.id); if (r?.level === "available" && (!f.lastNotified || Date.now() - f.lastNotified > 30 * 60e3)) { f.lastNotified = Date.now(); new Notification(L_("Spaces available", "有位喇"), { body: `${T_(r.cp.name)}: ${r.reading?.count ?? ""}` }); } }
  save("favs");
}

// ------------------------------------------------------ MTR transfers ----
function stationPanelHTML() {
  const station = activeStation();
  if (!station) return "";
  const options = stationParking(S.ranked, planningFilter());
  const listed = station.carParkId && S.ranked.find(r =>
    r.id === station.carParkId || r.cp.altIds?.includes(station.carParkId));
  const unavailable = listed && (listed.level === "full" || listed.level === "unknown");
  const row = r => {
    const { cp, reading } = r, walk = stationWalk(cp, station, S.navApp);
    const price = r.estHourly == null || !r.hasVehicleRate ? L_("Rate unknown", "收費不詳") : fmtHourly(r.estHourly, r.hourlyIsEstimate);
    const spaces = reading?.count == null ? L_("Spaces available", "有位") : L_(`${reading.count} ${reading.count === 1 ? "space" : "spaces"}`, `${reading.count} 個位`);
    const distance = r.dist < 10 ? L_("<10 m", "少於 10 米") : C.fmtDist(r.dist, S.lang);
    return `<div class="station-option">
      <button data-cp="${esc(cp.id)}">${esc(T_(cp.name))}</button>
      <div>${esc([distance, price, spaces].join(" · "))}</div>
      <div class="station-links">${freshHTML(r)}
        ${walk ? `<a href="${esc(walk.url)}" target="_blank" rel="noopener noreferrer" aria-label="${esc(L_(`Walk from ${T_(cp.name)} to ${T_(station)} in ${walk.app}`, `由${T_(cp.name)}步行去${T_(station)} · ${walk.app}`))}">${esc(L_("Walk via", "步行路線 ·"))} ${walk.app}</a>` : ""}
      </div>
    </div>`;
  };
  const evidence = station.offer
    ? `<a target="_blank" rel="noopener noreferrer" href="${esc(station.offer.source)}">${esc(L_("Olympian City", "奧海城"))}</a>
       ${esc(L_(`listed a Park & Ride offer on ${station.offer.checkedOn}. Check current terms and eligible garages.`, `於 ${station.offer.checkedOn} 曾列出泊車轉乘優惠，請確認最新條款及適用停車場。`))}`
    : `<a target="_blank" rel="noopener noreferrer" href="https://api.data.gov.hk/v1/carpark-info-vacancy?data=info&amp;lang=${S.lang === "en" ? "en_US" : "zh_TW"}&amp;carparkIds=${station.carParkId}">${esc(L_("Transport Department station car park record", "運輸署車站停車場紀錄"))}</a>`;
  return `<section id="station-panel" class="section" aria-labelledby="station-title">
    <div class="station-links"><h2 id="station-title">${esc(L_("Park & Ride", "港鐵泊車轉乘"))}</h2>
    </div>
    <p class="note">${esc(L_("Current reports within 1 km of the station. Approximate straight-line distances. Check pedestrian access and exits.", "車站 1 公里內嘅最新車位資料。直線距離只供參考，請確認行人通道同車站出入口。"))}</p>
    ${unavailable ? `<p class="note">${esc(T_(listed.cp.name))} · ${esc(T_(C.LEVEL_LABEL[listed.level]))}</p>` : ""}
    ${options.length ? options.map(row).join("") : `<p role="status">${esc(L_("No matching car parks with confirmed spaces nearby.", "附近冇符合篩選條件嘅已確認空位。"))}</p>`}
    <p class="note">${esc(L_("Park & Ride discounts excluded.", "未計泊車轉乘優惠。"))} ${evidence}</p>
  </section>`;
}

// ------------------------------------------------------------ search -----
let searchMode = null; // 'dest' | 'station' | {pick: fn}
// Approximate destination centres, not parking entrances. Kept with the shell
// so a landmark is still selectable offline or while the feeds are loading.
const LANDMARKS = [
  ["Central", "中環", 22.2819, 114.1582, "Central Station", "中環站"],
  ["Victoria Park", "維多利亞公園", 22.2822, 114.1892, "維園", "维多利亚公园", "维园"],
  ["Hong Kong International Airport", "香港國際機場", 22.3158, 113.9366, "HKIA", "Airport", "機場"],
  ["Mong Kok", "旺角", 22.3193, 114.1694, "Mong Kok Station", "旺角站"],
  ["Tsim Sha Tsui", "尖沙咀", 22.2976, 114.1722, "TST", "尖沙嘴"],
  ["Hong Kong West Kowloon Station", "香港西九龍站", 22.3049, 114.1648, "West Kowloon Station", "西九龍站", "高鐵站"],
  ["Hong Kong Convention and Exhibition Centre", "香港會議展覽中心", 22.2830, 114.1731, "HKCEC", "會展"],
  ["Kai Tak Sports Park", "啟德體育園", 22.3197, 114.2027, "Kai Tak Stadium", "啟德主場館"],
];
function localLandmarks(q) {
  const key = C.normText(q);
  if (key.length < 2) return [];
  const places = LANDMARKS.filter(([en, tc, , , ...aliases]) =>
    [en, tc, ...aliases].some(name => C.normText(name).startsWith(key)))
    .map(([en, tc, lat, lng]) => ({ title: L_(en, tc), subtitle: L_(tc, en), coordinate: { lat, lng }, kind: "landmark" }));
  return [...stationMatches(q, S.lang), ...places];
}
// Each edit replaces this object, even if the same text is re-entered. An
// earlier response can never replace the list or change a button's target.
let search = null;
function updateSearch() {
  const q = $("q").value.trim();
  search = { q, landmarks: searchMode === "station" ? stationMatches(q, S.lang) : localLandmarks(q), places: [], status: "idle" };
  renderSearchList();
  $("q-list").scrollTop = 0;
}
function openSearch(mode = "dest") {
  searchMode = mode;
  const el = $("search"); el.classList.add("on");
  el.innerHTML = `<div class="bar"><input id="q" type="search" maxlength="160" style="min-width:0" placeholder="${esc(L_("Place, mall, district or car park", "地點、商場、地區或停車場"))}" autocomplete="off" enterkeyhint="search" aria-label="${esc(L_("Search", "搜尋"))}"><button class="quiet" id="q-cancel">${esc(L_("Cancel", "取消"))}</button></div><div class="list" id="q-list"></div>`;
  if (mode === "station") $("q").placeholder = L_("MTR station", "港鐵站");
  updateSearch();
  $("q").focus();
  $("q").addEventListener("input", updateSearch);
  $("q").addEventListener("keydown", e => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (mode === "station") {
      if (search.landmarks.length === 1) $("q-list").querySelector("[data-pick]")?.click();
    } else if (search.status === "idle" && S.online && search.q.length >= 2) placeSearch("als");
    else if (search.status !== "loading") $("q-list").querySelector("[data-pick]")?.click();
  });
  $("q-cancel").onclick = closeSearch;
}
function closeSearch() {
  $("search").classList.remove("on");
  $("search").replaceChildren();
  searchMode = null;
  search = null;
}
function renderSearchList() {
  const { q, landmarks, places, status } = search;
  const list = $("q-list"); if (!list) return; const opt = (ic, title, sub, data) => `<button class="opt" ${data}><span class="ic">${icon(ic, 20)}</span><span class="txt">${esc(title)}${sub ? `<small>${esc(sub)}</small>` : ""}</span></button>`;
  let h = "";
  if (searchMode === "station") {
    h += `<h2 class="sect">${esc(L_(`Choose a station · ${STATIONS.length} in this pilot`, `選擇港鐵站 · 試行涵蓋 ${STATIONS.length} 個車站`))}</h2>`;
    if (!landmarks.length) h += `<p role="status">${esc(L_("No match. Clear the search to see the supported stations.", "未有相符車站。清除搜尋字眼即可查看支援嘅車站。"))}</p>`;
    landmarks.forEach((m, i) => { h += opt("train", m.title, m.subtitle, `data-pick="landmark:${i}"`); });
  } else if (!q.trim()) {
    h += opt("locate", L_("Current location", "而家位置"), "", `data-pick="current"`);
    for (const p of S.places) h += opt(p.role === "home" ? "home" : p.role === "work" ? "work" : "star", p.label, "", `data-pick="place:${esc(p.id)}"`);
    if (S.searches.length) { h += `<div class="sect"><span>${esc(L_("Recent", "最近"))}</span></div>`; for (const s of S.searches) h += opt("history", s.title, s.subtitle, `data-pick="search:${esc(s.key)}"`); }
    h += `<div class="sect"><span>${esc(L_("Browse by district", "按地區瀏覽"))}</span></div>`;
    for (const [rid, rn] of Object.entries(C.REGIONS)) h += `<details><summary style="min-height:44px;display:flex;align-items:center;font-weight:600">${esc(T_(rn))}</summary>${C.DISTRICTS.filter(d => d.region === rid).map(d => opt("map", T_(d.name), "", `data-pick="district:${d.id}"`)).join("")}</details>`;
  } else {
    const hint = msg => `<p role="status" class="note">${esc(msg)}</p>`;
    if (!S.online) h += hint(L_("Offline. Showing matches on this device.", "離線中，只顯示本機結果。"));
    else if (q.length >= 2) {
      if (status === "idle") h += `<button class="secondary" id="q-als">${esc(L_("Search HK addresses online", "網上搜尋香港地址"))}</button>`;
      if (status === "loading") h += hint(L_("Looking up places…", "搜尋地點中…"));
      if (status === "als-empty" || status === "als-error") {
        h += hint(status === "als-empty" ? L_("No matching HK address.", "搵唔到相符嘅香港地址。") : L_("HK address lookup unavailable.", "香港地址搜尋暫時無法使用。"));
        h += `<button class="secondary" id="q-osm">${esc(L_("Search OpenStreetMap instead", "改用 OpenStreetMap 搜尋"))}</button>
          <p class="note">${esc(L_("Send public place names only. Avoid private addresses.", "只請搜尋公眾地點，切勿傳送私人地址。"))}</p>`;
      }
      if (status === "osm-empty") h += hint(L_("No matches on OpenStreetMap. Try another name.", "OpenStreetMap 搵唔到結果，試下其他名稱。"));
      if (status === "osm-error") h += hint(L_("OpenStreetMap unavailable. Try again later.", "OpenStreetMap 暫時無法使用，請稍後再試。"));
    }
    if (places.length) {
      const source = status === "osm" ? '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">© OpenStreetMap contributors · ODbL</a>' : esc(L_("Hong Kong addresses", "香港地址"));
      h += `<div class="sect"><span>${source}</span></div>`;
      places.forEach((m, i) => { h += opt("pin", m.title, m.subtitle, `data-pick="maps:${i}"`); });
    }
    if (landmarks.length) {
      h += `<div class="sect"><span>${esc(L_("Landmarks · approximate", "地標 · 大約位置"))}</span></div>`;
      landmarks.forEach((m, i) => { h += opt(m.kind === "station" ? "train" : "pin", m.title, m.subtitle, `data-pick="landmark:${i}"`); });
    }
    const ds = C.districtsMatching(q); if (ds.length) { h += `<div class="sect"><span>${esc(L_("Districts", "地區"))}</span></div>`; for (const d of ds) h += opt("map", T_(d.name), T_(C.REGIONS[d.region]), `data-pick="district:${d.id}"`); }
    const cps = C.searchCarParks(q, S.carparks, 6); if (cps.length) { h += `<div class="sect"><span>${esc(L_("Car parks", "停車場"))}</span></div>`; for (const x of cps) h += opt("parking", T_(x.cp.name), T_(x.cp.address), `data-pick="cp:${esc(x.cp.id)}"`); }
    if (!ds.length && !cps.length && !landmarks.length && status === "idle") h += hint(L_("No local matches. Try a street, mall or district name.", "本機未有結果，試下街名、商場或者地區。"));
  }
  list.innerHTML = h;
  if ($("q-als")) $("q-als").onclick = () => placeSearch("als");
  if ($("q-osm")) $("q-osm").onclick = () => placeSearch("osm");
}
// No remote autocomplete. Only explicit submissions leave the device. Keep
// recent lookups (including misses) in memory, never in the diagnostics log.
const placeCache = new Map();
const lookupOptions = { headers: { Accept: "application/json" }, timeout: 6000, retries: 0, quiet: true, redirect: "error", credentials: "omit", referrerPolicy: "strict-origin" };
let lastOSM = 0, osmQueue = Promise.resolve();
async function nominatim(request) {
  // Share only a timestamp across tabs. No automated retries or query variants.
  const last = Math.max(lastOSM, Number(LS.get("osmSearchAt", 0)) || 0);
  const wait = 1100 - Math.max(0, Date.now() - last);
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  if (search !== request || !S.online) return [];
  lastOSM = Date.now();
  LS.set("osmSearchAt", lastOSM);
  // A country-code filter misses HK results. Restrict the search geographically.
  const { minLng, maxLat, maxLng, minLat } = C.HK;
  const params = new URLSearchParams({ format: "json", limit: 5, bounded: 1, viewbox: [minLng, maxLat, maxLng, minLat].join(","),
    "accept-language": S.lang === "en" ? "en" : "zh-TW", q: request.q });
  const rows = await fetchJSON("https://nominatim.openstreetmap.org/search?" + params, lookupOptions);
  return rows.map(x => {
    const [title, ...details] = String(x?.display_name || "").split(",");
    return { title: title.trim(), subtitle: details.slice(0, 2).join(",").trim(), coordinate: { lat: +x?.lat, lng: +x?.lon }, kind: "maps" };
  }).filter(x => x.title && C.inHK(x.coordinate));
}
async function placeSearch(provider) {
  const request = search;
  if (!request || request.status === "loading" || !S.online) return;
  const key = [provider, S.lang, request.q.toLowerCase()].join("|");
  request.status = "loading";
  renderSearchList();
  try {
    const cached = placeCache.get(key);
    let places;
    if (cached && Date.now() - cached.at < 600e3) places = cached.places;
    else {
      if (provider === "als") {
        const json = await fetchJSON(`https://www.als.gov.hk/lookup?q=${encodeURIComponent(request.q)}&n=6`, lookupOptions);
        places = C.alsPlaces(json, S.lang);
      } else {
        // Web Locks serialise across tabs where available. Always serialise
        // within this page, even with storage disabled.
        const run = () => nominatim(request);
        const lookup = osmQueue.then(() => navigator.locks ? navigator.locks.request("chk-nominatim", run) : run());
        osmQueue = lookup.catch(() => {});
        places = await lookup;
      }
      if (search !== request) return;
      if (placeCache.size >= 24) placeCache.delete(placeCache.keys().next().value);
      placeCache.set(key, { at: Date.now(), places });
    }
    request.places = places;
    request.status = places.length ? provider : provider + "-empty";
  } catch { request.status = provider + "-error"; }
  if (search === request) renderSearchList();
}
// Choosing a district in search filters to that district for that search only.
// Going back to your own location, or searching somewhere else, must not leave
// it hiding the car parks around you.
function dropDistrictFilter() { if (S.filter.districts?.length) { S.filter = { ...S.filter, districts: [] }; save("filter"); } }
function pickSearch(v) {
  const done = (place) => {
    if (!place.coordinate || !C.inHK(place.coordinate)) { dialog({ title: L_("Outside Hong Kong", "唔喺香港"), text: L_(`${place.title} is not in Hong Kong. This app covers Hong Kong car parks only.`, `${place.title}唔喺香港。呢個 app 只涵蓋香港停車場。`), okOnly: true }); return; }
    if (searchMode && searchMode.pick) { searchMode.pick(place); closeSearch(); return; }
    S.origin = { type: "place", place }; save("origin"); if (place.kind !== "district") dropDistrictFilter();
    if (place.kind !== "district") {
      const key = place.kind === "station" ? "station:" + place.stationId : place.title + "|" + (place.subtitle || "");
      S.searches = [{ key, title: place.title, subtitle: place.subtitle || "", coordinate: place.coordinate, kind: place.kind, stationId: place.stationId },
        ...S.searches.filter(s => s.key !== key)].slice(0, 8);
      save("searches");
    }
    // A previously opened Map may still be centred on a different station.
    mapCentred = false;
    closeSearch(); rerank(); render(); if (S.tab === "map") mapCentreOn(place.coordinate);
  };
  if (v === "current") { S.origin = { type: "current" }; save("origin"); dropDistrictFilter(); S.onboarded = true; save("onboarded"); startGeo(); closeSearch(); rerank(); render(); return; }
  const [kind, rest] = [v.slice(0, v.indexOf(":")), v.slice(v.indexOf(":") + 1)];
  if (kind === "cp") { const cp = S.carparks.find(c => c.id === rest); if (cp) done({ title: T_(cp.name), subtitle: T_(cp.address), coordinate: { lat: cp.lat, lng: cp.lng }, kind: "carPark", id: cp.id }); }
  else if (kind === "district") { const d = C.districtById(rest); const pts = S.carparks.filter(c => c.district === rest); const c = pts.length ? { lat: pts.reduce((a, p) => a + p.lat, 0) / pts.length, lng: pts.reduce((a, p) => a + p.lng, 0) / pts.length } : C.HK.centre;
    if (!(searchMode && searchMode.pick)) { S.filter = { ...S.filter, districts: [rest], maxDistanceMetres: null }; save("filter"); } done({ title: T_(d.name), subtitle: T_(C.REGIONS[d.region]), coordinate: c, kind: "district" }); }
  else if (kind === "place") { const p = S.places.find(x => x.id === rest); if (p) done({ title: p.label, subtitle: "", coordinate: p.coordinate, kind: "saved" }); }
  else if (kind === "search") {
    const s = S.searches.find(x => x.key === rest); if (!s) return;
    const station = s.kind === "station" && STATIONS.find(x => x.id === s.stationId);
    done(station ? stationPlace(station, S.lang) : { title: s.title, subtitle: s.subtitle, coordinate: s.coordinate, kind: s.kind || "recent" });
  }
  else if (kind === "maps" || kind === "landmark") { const m = (kind === "maps" ? search.places : search.landmarks)[+rest]; if (m) done(m); }
}

// --------------------------------------------------------------- map -----
const LEVEL_ICON = { available: "✓", limited: "!", full: "✕", unknown: "?" };
let map = null, markerLayer = null, meLayer = null, mapSpan = 0.03, mapCentred = false;
function ensureMap() {
  if (map) {
    const resume = onMapReturn;
    onMapReturn = null;
    resume?.();
    return;
  }
  const b = L.latLngBounds([C.HK.minLat, C.HK.minLng], [C.HK.maxLat, C.HK.maxLng]);
  const origin = originPoint(), centre = origin || C.HK.centre;
  mapCentred = !!origin;
  map = L.map("map", { preferCanvas: true, zoomControl: false, maxBounds: b, maxBoundsViscosity: 1.0, minZoom: 10, maxZoom: 19 }).setView([centre.lat, centre.lng], origin ? 16 : 11);
  addBaseLayers(map);
  markerLayer = L.layerGroup().addTo(map); meLayer = L.layerGroup().addTo(map);
  let t; map.on("moveend zoomend", () => { clearTimeout(t); t = setTimeout(paintMarkers, 150); });
}
function mapCentreOn(p, zoom = 16) { if (!map) return; map.setView([p.lat, p.lng], zoom); mapCentred = true; }
function paintMarkers() {
  if (!map || S.tab !== "map") return;
  const bounds = map.getBounds(), span = bounds.getNorth() - bounds.getSouth();
  const items = mapItems().filter(r => bounds.contains([r.cp.lat, r.cp.lng]));
  markerLayer.clearLayers();
  const clusters = clusterize(items, span);
  for (const c of clusters) {
    if (c.items.length === 1) { const r = c.items[0]; const label = (r.level === "available" || r.level === "limited") ? (r.reading?.count ?? "P") : r.level === "full" ? "0" : "?";
      const icon = L.divIcon({ className: "", html: `<div class="pin ${r.level}"><div class="b"><span>${LEVEL_ICON[r.level]}</span><span>${esc(label)}</span></div><div class="t"></div></div>`, iconSize: [40, 30], iconAnchor: [20, 30] });
      L.marker([r.cp.lat, r.cp.lng], { icon, title: T_(r.cp.name) }).on("click", () => openDetail(r.id)).addTo(markerLayer); }
    else { const free = c.items.filter(r => r.level === "available" || r.level === "limited").length;
      const icon = L.divIcon({ className: "", html: `<div class="cluster ${c.level}"><b>${c.items.length}</b><small>${free}✓</small></div>`, iconSize: [40, 40], iconAnchor: [20, 20] });
      L.marker([c.lat, c.lng], { icon }).on("click", () => map.setView([c.lat, c.lng], Math.min(19, map.getZoom() + 2))).addTo(markerLayer); }
  }
  meLayer.clearLayers(); const o = originPoint();
  if (o) { L.circleMarker([o.lat, o.lng], { radius: 7, color: "#fff", weight: 2, fillColor: "#1f70eb", fillOpacity: 1 }).addTo(meLayer); }
  const mt = $("map-top"); if (mt) { const cnt = mt.querySelector("[data-count]"); if (cnt) cnt.textContent = L_(`${items.length} in view`, `畫面內 ${items.length} 個`); }
}
function clusterize(items, span) {
  if (span <= 0.015) return items.map(r => ({ lat: r.cp.lat, lng: r.cp.lng, items: [r], level: r.level }));
  const cell = span / 7, buckets = new Map();
  for (const r of items) { const k = `${Math.floor(r.cp.lat / cell)}_${Math.floor(r.cp.lng / cell)}`; if (!buckets.has(k)) buckets.set(k, []); buckets.get(k).push(r); }
  return [...buckets.values()].map(g => ({ lat: g.reduce((a, r) => a + r.cp.lat, 0) / g.length, lng: g.reduce((a, r) => a + r.cp.lng, 0) / g.length, items: g,
    level: g.some(r => r.level === "available") ? "available" : g.some(r => r.level === "limited") ? "limited" : g.some(r => r.level === "full") ? "full" : "unknown" }));
}
function renderMap() {
  ensureMap();
  $("map-top").innerHTML = `<div class="destination"><button class="searchbox" id="map-search">${icon("search", 19)}<span class="${S.origin.type === "place" ? "val" : "ph"}">${esc(S.origin.type === "place" ? originLabel() : L_("Search destination", "搜尋目的地"))}</span></button>
    <button data-tab="find" aria-label="${esc(L_("Show list", "顯示清單"))}">${icon("list")}</button></div>
    ${filterBar()}
    <div class="status">${vacancyStatusHTML()}<span data-count></span></div>`;
  $("map-here").textContent = L_("Search this area", "喺呢區搵位");
  setTimeout(() => { map.invalidateSize(); const o = originPoint(); if (o && !mapCentred) mapCentreOn(o, 16); paintMarkers(); }, 50);
}

// ------------------------------------------------------------- saved -----
function parkedSessionHTML(s) {
  const time = ms => new Date(ms).toLocaleTimeString(S.lang === "en" ? "en-HK" : "zh-HK", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Hong_Kong" });
  const details = [[L_("Floor / zone", "樓層／區域"), s.floor], [L_("Bay", "車位"), s.bay], [L_("Entrance", "入口"), s.entrance]];
  return `<div class="card"><div class="sect" style="margin-top:0"><span class="accent">${icon("parking", 18)} ${esc(L_("Parked now", "而家泊咗"))}</span></div><h2 style="margin:0 0 4px">${esc(T_(s.name))}</h2>
    <p class="note">${esc(L_("Since", "由"))} ${time(s.startedAt)}${s.reminderAt ? ` · ${icon("bell", 15)} ${time(s.reminderAt)}` : ""}</p>
    <div class="parking-summary">
      <div><span>${esc(L_("Elapsed", "已停泊"))}</span><b class="timer" id="timer"></b></div>
      <div><span>${esc(L_("Estimated cost", "估計收費"))}</span><b id="parking-cost"></b></div>
    </div>
    <p id="parking-next"></p>
    <p class="note">${esc(L_("Check posted rates and paid time at the car park.", "請核對現場收費及已付時間。"))}</p>
    <dl class="dl" data-parking-location>${details.filter(([, value]) => value).map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("")}</dl>
    ${s.hasPhoto ? `<img id="parking-photo" alt="${esc(L_("My parking spot", "我嘅泊車位置"))}">` : ""}
    <div class="row2">
      <button class="secondary" data-act="editSession">${esc(L_("Edit spot & photo", "修改位置及相片"))}</button>
      ${s.hasPhoto ? `<button class="secondary" data-act="removePhoto">${esc(L_("Remove photo", "移除相片"))}</button>` : ""}
    </div>
    <div class="row2" style="margin-top:8px"><a class="primary" href="https://maps.apple.com/?daddr=${esc(s.lat)},${esc(s.lng)}&dirflg=w" target="_blank" rel="noopener">${icon("walk", 18)} ${esc(L_("Walk to car", "行返車位"))}</a><button class="secondary" data-act="endSession">${icon("stop", 16)} ${esc(L_("End", "結束"))}</button></div>
    <p style="margin:8px 0 0"><button data-cp="${esc(s.id)}" style="color:var(--accent);font-weight:600;min-height:40px">${esc(L_("Car park details", "停車場詳情"))}</button></p></div>`;
}

async function showParkingPhoto(s) {
  const img = $("parking-photo");
  const photo = await IDB.get("parkingPhoto");
  if (!img?.isConnected) return;
  if (photo?.startedAt !== s.startedAt || !(photo.blob instanceof Blob)) {
    img.replaceWith(L_("Photo unavailable on this device.", "呢部機未能讀取相片。"));
    return;
  }
  const src = URL.createObjectURL(photo.blob);
  img.onload = img.onerror = () => URL.revokeObjectURL(src);
  img.src = src;
}

function runParkingTimer(s) {
  const cp = s.rateCard || rec(s.id)?.cp;
  const price = amount => "HK$" + amount;
  let minute, clockMinute, bill;
  function update() {
    if (S.tab !== "saved" || !S.session) { clearInterval(tick); return; }
    const now = Date.now(), elapsed = Math.max(0, now - s.startedAt);
    $("timer").textContent = fmtDur(elapsed);
    // Reprice at elapsed-minute boundaries and when a meter's clock changes.
    if (minute !== Math.floor(elapsed / 60000) || clockMinute !== Math.floor(now / 60000)) {
      minute = Math.floor(elapsed / 60000);
      clockMinute = Math.floor(now / 60000);
      bill = (s.vehicleType || vehicle()?.type || "privateCar") === "privateCar" && C.parkingBill?.(cp, s.startedAt, now, S.holidays);
      $("parking-cost").textContent = bill && !bill.tooLong ? price(bill.total) : L_("Unavailable", "未有資料");
    }
    const next = $("parking-next");
    if (bill?.tooLong) next.textContent = L_("Maximum stay exceeded. Check the meter.", "已超出泊車時限，請檢查咪錶。");
    else if (bill?.nextAt > now && bill.nextTotal != null) {
      const remaining = fmtDur(Math.ceil((bill.nextAt - now) / 1000) * 1000);
      next.textContent = L_(`Rises to ${price(bill.nextTotal)} in ${remaining}`, `${remaining} 後加至 ${price(bill.nextTotal)}`);
    } else next.textContent = bill?.flat ? T_(C.FLAT_NAME[bill.flat]) : L_("Next charge unknown", "未能確定下次收費時間");
  }
  update();
  tick = setInterval(update, 1000);
}

let tick = null;
function renderSaved() {
  const el = $("panel-saved"); let h = `<h1>${esc(L_("Saved", "已儲存"))}</h1>`;
  if (S.session) {
    h += parkedSessionHTML(S.session);
  } else if (S.lastSession) h += `<div class="sect"><span>${esc(L_("Last parked", "上次泊車"))}</span></div><button class="list-item" data-cp="${esc(S.lastSession.id)}"><span>${icon("parking", 18)}</span><span class="txt">${esc(T_(S.lastSession.name))}<small>${new Date(S.lastSession.startedAt).toLocaleString(S.lang === "en" ? "en-HK" : "zh-HK")}</small></span></button>`;
  h += storageTip();
  const often = Object.entries(S.visits).map(([id, v]) => ({ id, ...v })).sort((a, b) => (b.n - a.n) || (b.lastAt - a.lastAt)).slice(0, 5);
  if (often.length) {
    h += `<div class="sect"><span>${icon("parking", 18)} ${esc(L_("Where you park", "你常泊嘅地方"))}</span></div>`;
    for (const o of often) { const r = rec(o.id), nm = r ? T_(r.cp.name) : (S.recents.find(x => x.id === o.id) ? T_(S.recents.find(x => x.id === o.id).name) : o.id);
      h += `<button class="list-item" data-cp="${esc(o.id)}"><span>${icon("parking", 18)}</span><span class="txt">${esc(nm)}<small>${esc(L_(`${o.n} time${o.n > 1 ? "s" : ""}`, `${o.n} 次`))}${o.lastAt ? " · " + esc(L_("last", "上次")) + " " + new Date(o.lastAt).toLocaleDateString(S.lang === "en" ? "en-HK" : "zh-HK") : ""}</small></span>${r ? badge(r) : ""}</button>`; }
  }
  h += `<div class="sect"><span>${icon("star", 18)} ${esc(L_("Favourite car parks", "常用停車場"))}</span></div>`;
  const favs = [...S.favs].sort((a, b) => (b.pinned - a.pinned) || (b.at - a.at));
  if (!favs.length) h += `<p class="note">${esc(L_("Tap the star on any car park to keep it here.", "喺任何停車場撳星星就會存喺度。"))}</p>`;
  for (const f of favs) { const r = rec(f.id);
    h += `<div class="list-item"><button class="txt" data-cp="${esc(f.id)}" style="text-align:left">${f.pinned ? icon("tack", 15) + " " : ""}${esc(T_(f.name))}<small>${r ? esc((r.dist != null ? C.fmtDist(r.dist, S.lang) + " · " : "") + C.freshnessText(r.fresh, r.reading?.updatedAt, S.now, S.lang)) : esc(L_("Not in the current feed", "目前資料未有此停車場"))}${f.watch ? " · " + icon("bell", 14) : ""}</small></button>${r ? badge(r) : ""}
      <div class="act"><button data-pin="${esc(f.id)}" aria-label="${esc(L_("Pin", "置頂"))}" aria-pressed="${f.pinned}">${icon("tack", 18)}</button><button data-watch="${esc(f.id)}" aria-label="${esc(L_("Alert when spaces free up", "有位時提醒"))}" aria-pressed="${f.watch}">${icon("bell", 18)}</button><button data-unfav="${esc(f.id)}" aria-label="${esc(L_("Remove", "移除"))}">${icon("close", 18)}</button></div></div>`; }
  h += `<div class="sect"><span>${icon("history", 18)} ${esc(L_("Recent car parks", "最近去過"))}</span></div>`;
  if (!S.recents.length) h += `<p class="note">${esc(L_("Car parks you navigate to appear here.", "你導航過嘅停車場會顯示喺度。"))}</p>`;
  for (const x of S.recents.slice(0, 10)) h += `<button class="list-item" data-cp="${esc(x.id)}"><span>${icon("history", 18)}</span><span class="txt">${esc(T_(x.name))}<small>${new Date(x.at).toLocaleString(S.lang === "en" ? "en-HK" : "zh-HK")}</small></span></button>`;
  h += `<div class="sect"><span>${icon("pin", 18)} ${esc(L_("Saved places", "已儲存地點"))}</span></div>`;
  for (const role of ["home", "work"]) { const p = S.places.find(x => x.role === role);
    h += p ? `<div class="list-item"><button class="txt" data-goplace="${esc(p.id)}" style="text-align:left">${icon(role === "home" ? "home" : "work", 18)} ${esc(p.label)}</button><div class="act"><button data-delplace="${esc(p.id)}" aria-label="${esc(L_("Delete", "刪除"))}">${icon("close", 18)}</button></div></div>`
             : `<button class="list-item" data-addplace="${role}"><span>${icon("plus", 18)}</span><span class="txt">${esc(role === "home" ? L_("Add Home", "加入屋企") : L_("Add Work", "加入公司"))}</span></button>`; }
  for (const p of S.places.filter(x => x.role === "custom")) h += `<div class="list-item"><button class="txt" data-goplace="${esc(p.id)}" style="text-align:left">${icon("star", 18)} ${esc(p.label)}</button><div class="act"><button data-delplace="${esc(p.id)}" aria-label="${esc(L_("Delete", "刪除"))}">${icon("close", 18)}</button></div></div>`;
  h += `<button class="list-item" data-addplace="custom"><span>${icon("plus", 18)}</span><span class="txt">${esc(L_("Add another place", "加入其他地點"))}</span></button>`;
  if (S.searches.length) { h += `<div class="sect"><span>${icon("search", 18)} ${esc(L_("Recent searches", "最近搜尋"))}</span><small><button data-act="clearSearches" style="color:var(--accent)">${esc(L_("Clear", "清除"))}</button></small></div>`; for (const s of S.searches) h += `<button class="list-item" data-gosearch="${esc(s.key)}"><span>${icon("search", 18)}</span><span class="txt">${esc(s.title)}<small>${esc(s.subtitle)}</small></span></button>`; }
  el.innerHTML = h;
  clearInterval(tick);
  if (S.session) {
    runParkingTimer(S.session);
    if (S.session.hasPhoto) showParkingPhoto(S.session);
  }
}
const fmtDur = (ms) => { const s = Math.floor(ms / 1000); return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };

// ----------------------------------------------------------- vehicle -----
function renderVehicle() {
  const el = $("panel-vehicle"); let h = `<h1>${esc(L_("Vehicle", "車輛"))}</h1>` + storageTip();
  if (!S.vehicles.length) h += `<div class="card"><h2 style="margin:0 0 6px;font-size:17px">${esc(L_("Add your vehicle", "加入你架車"))}</h2><p class="note">${esc(L_("Height and type are used to warn about low clearances and hide car parks with no spaces for your vehicle. Stored on this device only.", "車高同車種用嚟提醒限高，同隱藏冇你車種車位嘅停車場。只會存喺呢部機。"))}</p><button class="primary" data-act="addVehicle">${icon("plus", 18)} ${esc(L_("Add vehicle", "加入車輛"))}</button></div>`;
  for (const v of S.vehicles) { const active = v.id === (vehicle()?.id);
    h += `<div class="list-item"><button class="txt" data-editveh="${esc(v.id)}" style="text-align:left"><b>${esc(v.nickname)}</b>${active ? ` <span style="color:var(--accent);font-size:12px;font-weight:600">${esc(L_("Active", "使用中"))}</span>` : ""}<small>${esc([T_(C.VEHICLE_NAME[v.type]), C.dimensionsText(v), v.needsEVCharging ? L_("EV", "電動車") : null, v.maxHourlyRateHKD ? L_(`≤ $${v.maxHourlyRateHKD}/hr`, `≤ $${v.maxHourlyRateHKD}/小時`) : null].filter(Boolean).join(" · "))}</small></button>
      <div class="act">${active ? "" : `<button data-useveh="${esc(v.id)}">${esc(L_("Use", "使用"))}</button>`}<button data-delveh="${esc(v.id)}" aria-label="${esc(L_("Delete", "刪除"))}">${icon("close", 18)}</button></div></div>`; }
  if (S.vehicles.length) h += `<button class="list-item" data-act="addVehicle"><span>${icon("plus", 18)}</span><span class="txt">${esc(L_("Add another vehicle", "加入另一架車"))}</span></button>`;
  h += `<p class="note">${esc(L_("Car parks with missing height or fee data are never hidden automatically. They show as \"Not confirmed\" so you can decide. Length and width are compared with the standard Hong Kong bay (5.0 × 2.5 m).", "限高或收費資料缺失嘅停車場唔會自動隱藏，會顯示「未確認」由你決定。車長車闊會同香港標準車位（5.0 × 2.5 米）比較。"))}</p>`;
  el.innerHTML = h;
}
function openVehicleEditor(v) {
  const isNew = !v; v = v || { id: "v" + Date.now(), nickname: L_("My car", "我架車"), type: "privateCar", heightMetres: null, lengthMetres: null, widthMetres: null, needsEVCharging: false, prefersAccessible: false, maxHourlyRateHKD: null, avoidNoLiveData: false, preferredDistricts: [] };
  const sw = (k, label) => `<div class="field"><label>${esc(label)}</label><button type="button" class="switch" role="switch" aria-checked="${!!v[k]}" data-sw="${k}"></button></div>`;
  $("sheet").innerHTML = `<div class="sheet-head"><span class="grab"></span><button class="quiet" data-close>${esc(L_("Cancel", "取消"))}</button><h2>${esc(isNew ? L_("New vehicle", "新車輛") : L_("Edit vehicle", "編輯車輛"))}</h2><button class="quiet" id="veh-save" style="color:var(--accent)">${esc(L_("Save", "儲存"))}</button></div>
    <form class="form" id="veh-form">
      <div class="section"><div class="field"><label for="v-name">${esc(L_("Nickname", "暱稱"))}</label><input id="v-name" type="text" value="${esc(v.nickname)}" placeholder="MIFA 9"></div>
        <div class="field"><label for="v-type">${esc(L_("Type", "車種"))}</label><select id="v-type">${C.VEHICLE_TYPES.map(k => `<option value="${k}" ${v.type === k ? "selected" : ""}>${esc(T_(C.VEHICLE_NAME[k]))}</option>`).join("")}</select></div>
        <div class="field"><label for="v-h">${esc(L_("Height (m)", "車高（米）"))}</label><input id="v-h" type="number" step="0.01" inputmode="decimal" placeholder="1.84" value="${v.heightMetres ?? ""}"></div>
        <div class="field"><label for="v-l">${esc(L_("Length (m)", "車長（米）"))}</label><input id="v-l" type="number" step="0.01" inputmode="decimal" placeholder="5.27" value="${v.lengthMetres ?? ""}"></div>
        <div class="field"><label for="v-w">${esc(L_("Width (m)", "車闊（米）"))}</label><input id="v-w" type="number" step="0.01" inputmode="decimal" placeholder="2.00" value="${v.widthMetres ?? ""}"></div>
        <p class="note">${esc(L_("Overall height including roof box or antenna. Leave blank if unsure. Length and width give a bay-size note only; height is the hard limit.", "包括車頂箱或天線嘅總高度，唔肯定可留空。車長車闊只作車位尺寸提示，限高係硬性限制。"))}</p></div>
      <div class="section">${sw("needsEVCharging", L_("Needs EV charging", "需要電動車充電"))}${sw("prefersAccessible", L_("Prefer accessible parking", "優先傷健車位"))}
        <div class="field"><label for="v-rate">${esc(L_("Max hourly rate (HK$)", "每小時上限（港元）"))}</label><input id="v-rate" type="number" inputmode="numeric" placeholder="${esc(L_("Any", "不限"))}" value="${v.maxHourlyRateHKD ?? ""}"></div>
        ${sw("avoidNoLiveData", L_("Rank car parks without live data lower", "冇即時資料嘅停車場排後啲"))}</div>
      <div class="section"><h3>${esc(L_("Frequent districts", "常去地區"))}</h3>${Object.entries(C.REGIONS).map(([rid, rn]) => `<details><summary style="min-height:40px;display:flex;align-items:center">${esc(T_(rn))}</summary>${C.DISTRICTS.filter(d => d.region === rid).map(d => `<div class="field"><label>${esc(T_(d.name))}</label><button type="button" class="switch" role="switch" aria-checked="${v.preferredDistricts.includes(d.id)}" data-dist="${d.id}"></button></div>`).join("")}</details>`).join("")}</div>
    </form>`;
  $("sheet").hidden = false; requestAnimationFrame(() => { $("sheet").classList.add("on"); $("scrim").classList.add("on"); }); focusSheet();
  $("veh-form").addEventListener("submit", (e) => e.preventDefault());   // script-src 'self' blocks an inline onsubmit
  $("veh-save").onclick = () => {
    const n = (id, lo, hi) => { const x = parseFloat($(id).value.replace(",", ".")); return Number.isFinite(x) && x >= lo && x <= hi ? x : null; };
    const nv = { ...v, nickname: $("v-name").value.trim() || v.nickname, type: $("v-type").value, heightMetres: n("v-h", 0.5, 6), lengthMetres: n("v-l", 1, 20), widthMetres: n("v-w", 0.5, 4), maxHourlyRateHKD: n("v-rate", 1, 999) };
    for (const b of $("veh-form").querySelectorAll("[data-sw]")) nv[b.dataset.sw] = b.getAttribute("aria-checked") === "true";
    nv.preferredDistricts = [...$("veh-form").querySelectorAll("[data-dist][aria-checked='true']")].map(b => b.dataset.dist);
    const i = S.vehicles.findIndex(x => x.id === nv.id); if (i >= 0) S.vehicles[i] = nv; else S.vehicles.push(nv);
    if (isNew || !S.activeVehicleId) S.activeVehicleId = nv.id; save("vehicles"); save("activeVehicleId");
    S.filter.vehicleType = vehicle()?.type || "privateCar"; save("filter");
    closeSheet(); rerank(); render(); toast(L_("Vehicle saved", "已儲存車輛"));
  };
}

// -------------------------------------------------------------- more -----
// Check the published status independently of the device's live feeds. An
// app refresh must never launch a workflow or count as a scheduled sample.
const health = { report: null, pending: false, attemptedAt: 0, failed: false };
function validReport(r) {
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const date = s => typeof s === "string" && Number.isFinite(Date.parse(s));
  return date(r?.checkedAt) && Date.parse(r.checkedAt) <= Date.now() + 60000 &&
    ["schedule", "push", "workflow_dispatch"].includes(r.trigger) &&
    count(r.carParks) && count(r.meterZones) && (r.run == null || count(r.run)) &&
    (r.hoursLast24 == null || (count(r.hoursLast24) && r.hoursLast24 <= 24)) &&
    [r.lastScheduledAt, r.latestObservation].every(t => t == null || (date(t) && Date.parse(t) <= Date.parse(r.checkedAt)));
}
async function loadHealth(force = false) {
  if (!S.online || health.pending || (!force && Date.now() - health.attemptedAt < 60000)) return;
  health.pending = true;
  health.attemptedAt = Date.now();
  try {
    const r = await fetchJSON("data/patterns/status.json", { quiet: true, retries: 0, timeout: 8000 });
    if (!validReport(r) || (health.report && Date.parse(r.checkedAt) < Date.parse(health.report.checkedAt))) throw new Error("Invalid collector status");
    health.report = r;
    health.failed = false;
  } catch { health.failed = true; }
  finally {
    health.pending = false;
    if (S.tab === "more" && $("app-health")) $("app-health").innerHTML = healthHTML();
  }
}
function hkStamp(at, withTime = true) {
  if (!at) return L_("Unknown", "未知");
  return new Date(at).toLocaleString(L_("en-GB", "zh-HK"), {
    timeZone: "Asia/Hong_Kong", month: "short", day: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } : { year: "numeric" }),
  });
}
function healthRow(label, value, signal = "") {
  return `<div class="health-row"><span>${esc(label)}</span><strong class="${signal}">${esc(value)}</strong></div>`;
}
function feedIssue(name, reason) {
  const detail = {
    stale: L_("data too old", "資料過時"), previous_hour: L_("previous hour only", "只有上一小時資料"),
    future: L_("future timestamp", "時間超前"), missing_timestamp: L_("missing timestamp", "缺少時間"),
    invalid_timestamp: L_("invalid timestamp", "時間錯誤"), incomplete: L_("incomplete sensors", "感應器資料不全"),
    no_active_bays: L_("no active bays", "沒有運作中泊位"), timeout: L_("timed out", "逾時"),
    http_error: L_("server error", "伺服器錯誤"), network_error: L_("connection failed", "連線失敗"),
  };
  return name + " · " + (Object.hasOwn(detail, reason) ? detail[reason] : L_("no usable readings", "沒有可用讀數"));
}
function collectorHTML() {
  const r = health.report;
  const unavailable = !S.online || health.failed;
  const warnings = [];
  if (unavailable) warnings.push(!S.online ? L_("Offline. Collector status unavailable.", "離線，未能查詢收集狀態。")
    : L_("Couldn’t refresh the collector report.", "未能更新收集報告。"));
  if (!r && !unavailable) return `<p>${esc(L_("Checking collector…", "正在檢查收集狀態…"))}</p>`;
  let body = "";
  if (r) {
    const auto = r.trigger === "schedule" ? r.checkedAt : r.lastScheduledAt;
    const delayed = !auto || Date.now() - Date.parse(auto) > 2 * 3600e3;
    const kind = r.trigger === "schedule" ? L_("Automatic", "自動") :
      r.trigger === "push" ? L_("Release check", "發佈檢查") : L_("Manual check", "手動檢查");
    const heading = kind + (r.run == null ? "" : " #" + r.run);
    if (unavailable) warnings.push(L_("Showing the last report.", "顯示上次報告。"));
    else if (delayed) warnings.push(auto ? L_("No automatic check in the past 2 hours.", "過去兩小時未有自動檢查。")
      : L_("Automatic checks unconfirmed.", "未能確認自動檢查。"));
    if (r.day === "holiday") warnings.push(L_("Holiday check. Regular history paused.", "假期檢查，暫停記錄一般日子資料。"));
    if (r.stale) warnings.push(L_("History is missing or over 3 days old.", "缺少歷史資料或已超過三日。"));
    if (!r.carParks) warnings.push(feedIssue(L_("Car parks", "停車場"), r.feeds?.carParks?.reason));
    if (!r.meterZones) warnings.push(feedIssue(L_("Meters", "咪錶"), r.feeds?.meterZones?.reason));
    body = healthRow(heading, hkStamp(r.checkedAt)) +
      (r.trigger === "schedule" ? "" : healthRow(L_("Last automatic", "上次自動檢查"), hkStamp(auto))) +
      healthRow(L_("Last sample", "上次記錄"), hkStamp(r.latestObservation)) +
      `<p>${esc(L_(`${r.carParks} car parks · ${r.meterZones} meter zones at this check`, `本次檢查涵蓋 ${r.carParks} 個停車場及 ${r.meterZones} 個咪錶區`))}</p>`;
    if (r.hoursLast24 != null) {
      body += healthRow(L_("Hours sampled at check", "檢查時已記錄時數"), `${r.hoursLast24} / 24`) +
        `<div class="coverage" aria-hidden="true">${Array.from({ length: 24 }, (_, i) => i < r.hoursLast24 ? "<i></i>" : "<b></b>").join("")}</div>`;
    }
  }
  return body + (warnings.length ? `<div class="health-alert">${warnings.map(esc).join("<br>")}</div>` : "");
}
function healthHTML() {
  const liveRow = (key, title) => {
    const feed = S.vacancyFeeds[key];
    const recent = S.online && feed.state === "updated" && Date.now() - (feed.sourceAt ?? feed.at) <= C.FRESH.live;
    return healthRow(title, feedStatusText(feed), recent ? "good" : "uncertain");
  };
  return `<div class="health-title"><h2>${icon("activity", 22)}${esc(L_("App health", "應用程式狀態"))}</h2>
      <button id="health-refresh" ${health.pending || S.busy ? "disabled" : ""}>${esc(health.pending || S.busy ? L_("Checking…", "檢查中…") : L_("Refresh", "更新"))}</button></div>
    ${liveRow("carparks", L_("Car parks", "停車場"))}${liveRow("meters", L_("Meters", "咪錶"))}
    <div class="health-history">
      <h3>${esc(L_("Forecast collector", "預測資料收集"))}<small>${esc(L_("Hong Kong time", "香港時間"))}</small></h3>
      ${collectorHTML()}
    </div>
    <p>${esc(L_("Plan a stay to see progress for each location. An estimate needs at least 4 comparable days.", "規劃泊車時可查看各地點的進度。預測至少需要四個同類日子的記錄。"))}</p>
    <div class="directories">${healthRow(L_("Car park directory", "停車場名錄"), hkStamp(S.infoAt, false))}
      ${healthRow(L_("Meter directory", "咪錶名錄"), hkStamp(S.metersAt, false))}</div>`;
}
function renderMore() {
  const el = $("panel-more"); const installed = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  loadHealth();
  el.innerHTML = `<div class="page-heading"><h1>${esc(L_("More", "更多"))}</h1><span class="build">${RELEASE} · ${esc(APP_VERSION)}</span></div>
    <section class="section" id="app-health" aria-live="polite">${healthHTML()}</section>
    ${installed ? "" : `<div class="card"><h2 style="margin:0 0 6px;font-size:17px">${icon("phone", 19)} ${esc(L_("Add to your Home Screen", "加到主畫面"))}</h2><p class="note">${esc(/iPhone|iPad/.test(navigator.userAgent) ? L_("In Safari tap the Share button, then \"Add to Home Screen\". The app then opens full screen and works offline.", "喺 Safari 撳分享按鈕，再揀「加入主畫面」。之後會全屏開啟，離線亦可用。") : L_("In Chrome tap the menu, then \"Install app\" or \"Add to Home screen\".", "喺 Chrome 撳選單，再揀「安裝應用程式」或「加到主畫面」。"))}</p></div>`}
    <div class="section"><h3>${icon("chat", 19)} ${esc(L_("Ask or report", "查詢或報告"))}</h3><p class="note">${esc(L_("Ask about any car park's fees, height limit, hours or spaces, or report wrong information. Works offline, on the data already here.", "查詢任何停車場嘅收費、限高、開放時間或空位，或者報告錯誤資料。離線都用得，用嘅係 app 內已有嘅資料。"))}</p><button class="primary" data-act="chat">${icon("chat", 19)} ${esc(L_("Open assistant", "開啟小助手"))}</button></div>
    <div class="section form"><div class="field"><label>${esc(L_("Language", "語言"))}</label><select id="m-lang"><option value="en" ${S.lang === "en" ? "selected" : ""}>English</option><option value="tc" ${S.lang === "tc" ? "selected" : ""}>繁體中文</option></select></div>
      <div class="field"><label>${esc(L_("Navigate with", "導航 app"))}</label><select id="m-nav"><option value="apple" ${S.navApp === "apple" ? "selected" : ""}>Apple Maps</option><option value="google" ${S.navApp === "google" ? "selected" : ""}>Google Maps</option><option value="waze" ${S.navApp === "waze" ? "selected" : ""}>Waze</option></select></div>
      <div class="field"><label>${esc(L_("Alert when a watched car park has spaces (while open)", "常用停車場有位時提醒（開啟時）"))}</label><button class="switch" role="switch" aria-checked="${S.alerts}" id="m-alerts"></button></div></div>
    <div class="section"><h3>${esc(L_("About the data", "關於資料"))}</h3>
      <p class="note"><b>${esc(T_(C.SOURCE_ATTRIBUTION.transportDepartmentOneStop))}</b><br>${esc(L_("Live spaces for participating car parks. Coverage depends on operators; counts may be delayed or inconsistent, and a reading older than an hour is shown as no live data.", "參與停車場嘅即時空位。覆蓋範圍視乎營運商；數字或有延遲或不一致，超過一小時嘅讀數顯示為冇即時資料。"))}</p>
      <p class="note"><b>${esc(T_(C.SOURCE_ATTRIBUTION.transportDepartmentMeters))}</b><br>${esc(L_("Every private-car meter bay, grouped by street section; the count is bays whose sensor reports vacant.", "所有私家車咪錶位，按路段分組；數字係感應器報「吉」嘅泊位數。"))}</p>
      <p class="note"><b>${esc(T_(C.SOURCE_ATTRIBUTION.openStreetMap))}</b> · <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">openstreetmap.org/copyright</a><br>${esc(L_("Car parks and mall car parks no feed covers (Harbour City, Times Square, IFC, Pacific Place, Festival Walk and hundreds more), plus mapped vehicle entrances and the map itself.", "所有資料來源未涵蓋嘅停車場及商場停車場（海港城、時代廣場、國金、太古廣場、又一城等數百個），以及入口點同地圖本身。"))}</p>
      <p class="note"><b>${esc(L_("Operator-published facts", "營運商公佈資料"))}</b><br>${esc(L_("Tariffs, hours and phone numbers read from operators' own parking pages, stored with the page address and the date checked, shown on each detail.", "收費、時間及電話由營運商官方泊車網頁抄錄，記錄網址同核對日期，詳情頁會顯示。"))}</p>
      <p class="note"><b>${esc(L_("Typical availability", "時段參考"))}</b><br>${esc(L_("Recorded by this app's own scheduled job, which reads the Transport Department feeds once an hour and keeps an average per hour of the day. It appears only after at least three readings for that hour, and never for a car park with no live feed.", "由本 app 嘅定時程式每小時讀取運輸署資料並按時段計算平均值。同一時段最少三次紀錄先會顯示，冇即時資料嘅停車場唔會有。"))}</p>
      <p class="note"><b>${esc(L_("Map", "地圖"))}</b><br>${esc(L_("Basemap and labels © Lands Department, through the Common Spatial Data Infrastructure portal (free government map service). Falls back to OpenStreetMap tiles if unavailable.", "底圖及標注 © 地政總署，經空間數據共享平台提供（免費政府地圖服務）。如無法連接則改用 OpenStreetMap 地圖。"))}</p>
      <p class="note"><b>${esc(L_("Address search", "地址搜尋"))}</b><br>${esc(L_("Government Address Lookup Service (als.gov.hk), with OpenStreetMap Nominatim as fallback. Only Hong Kong results are accepted.", "政府地址查詢服務（als.gov.hk），OpenStreetMap Nominatim 作後備。只接受香港結果。"))}</p></div>
    <div class="section"><h3>${esc(L_("Privacy", "私隱"))}</h3><p class="note">${esc(L_("Location is used only while the app is open, only to show nearby car parks and distances, and is never uploaded. Favourites, vehicles, parking sessions and reports stay in this browser. The app talks to DATA.GOV.HK, OpenStreetMap tiles and Nominatim. No account, no analytics, no ads.", "定位只會喺 app 開啟時使用，用嚟顯示附近停車場同距離，唔會上傳。常用、車輛、泊車紀錄同報告只存喺呢個瀏覽器。本 app 只連接資料一線通、OpenStreetMap 地圖及 Nominatim。唔使登入、冇分析追蹤、冇廣告。"))}</p></div>
    <div class="section"><h3>${esc(L_("Known limitations", "已知限制"))}</h3><p class="note">${esc(L_("Live counts exist only where the operator publishes. Swire, Wharf and Hongkong Land malls do not; they are information only. Fees change; verify on site. Distances are straight-line. The parking reminder fires only while the app is open. Length and width warnings use the standard 5.0 × 2.5 m bay because no car park publishes bay sizes.", "即時空位只限有向平台提供資料嘅營運商；太古、九倉、置地商場冇提供，只作參考。收費會變，請以現場為準。距離為直線。泊車提醒只會喺 app 開啟時發出。車長車闊提示以標準 5.0 × 2.5 米車位為準。"))}</p></div>
    <div class="section"><h3>${icon("download", 18)} ${esc(L_("Backup & restore", "備份與還原"))}</h3><p class="note">${esc(L_("Favourites, vehicles and places live on this phone only. Copy a backup code to move them to another phone, or from Safari into the Home Screen app.", "常用、車輛同地點只存喺呢部手機。複製備份代碼可以搬去另一部手機，或者由 Safari 搬入主畫面 app。"))}</p>
      <div class="row2"><button class="secondary" data-act="backup">${icon("copy", 18)} ${esc(L_("Copy backup code", "複製備份代碼"))}</button><button class="secondary" data-act="restore">${icon("download", 18)} ${esc(L_("Restore", "還原"))}</button></div></div>
    <div class="section"><h3>${icon("activity", 18)} ${esc(L_("Diagnostics", "診斷"))}</h3>${S.errors.length ? S.errors.map(e => `<p class="err">${new Date(e.at).toLocaleString(S.lang === "en" ? "en-HK" : "zh-HK")} · ${esc(e.url)}<br>${esc(e.msg)}</p>`).join("") + `<button class="secondary" data-act="clearErrors" style="margin-top:8px">${esc(L_("Clear log", "清除記錄"))}</button>` : `<p class="note">${esc(L_("No feed errors recorded. The last ten failures appear here so you can tell what went wrong.", "未有資料錯誤記錄。最近十次失敗會顯示喺呢度，方便你了解出咗咩問題。"))}</p>`}</div>
    <div class="section"><h3>${esc(L_("My issue reports", "我嘅問題報告"))}</h3>${S.reports.length ? S.reports.map((r, i) => `<p class="note"><b>${esc(reportKindLabel(r.kind))}</b> · ${esc(reportAbout(r))} · ${new Date(r.at).toLocaleString()}<br>${esc(r.details)}${r.sentAt ? ` · ${icon("check", 15)} ${esc(L_("sent", "已傳送"))}` : ` · <button data-sendreport="${i}" style="color:var(--accent);font-weight:600;min-height:32px">${esc(L_("Send to developer", "傳送給開發者"))}</button>`}</p>`).join("") : `<p class="note">${esc(L_("None yet. Tell the assistant (💬) what is wrong; reports are saved here and can be sent to the developer as a GitHub issue.", "未有。話俾小助手（💬）知有咩錯；報告會存喺呢度，並可以透過 GitHub issue 傳送給開發者。")).replace("💬", icon("chat", 15))}</p>`}
      ${S.reports.length ? `<button class="secondary" data-act="shareReports">${icon("share", 18)} ${esc(L_("Share reports", "分享報告"))}</button>` : ""}</div>
    <div class="section"><h3>${esc(L_("Licence", "使用條款"))}</h3><p class="note">${esc(L_("Free for personal, non-commercial use. Selling this app, running it as a service or using it to promote a business is not permitted without written permission. Provided as is; always check the signs at the car park.", "只限個人非商業用途。未經書面許可，不得出售本 app、作為服務營運或用於推廣業務。按現狀提供；請以停車場現場標示為準。"))} <a href="https://github.com/agsm26/hk-parking/blob/main/LICENSE.md" target="_blank" rel="noopener">LICENSE.md</a></p></div>
    <div class="section"><button class="secondary" data-act="clearCache">${esc(L_("Clear cached feed data", "清除快取資料"))}</button></div>
    <p class="note" style="text-align:center">搵車位 · Car Park HK · ${esc(L_("OpenStreetMap directory, Sep 2026", "OpenStreetMap 名錄，2026 年 9 月"))}</p>`;
  $("m-lang").onchange = e => { S.lang = e.target.value; save("lang"); document.documentElement.lang = S.lang === "en" ? "en-HK" : "zh-HK"; render(); chatLabels(); if (map) relayer(map); };
  $("m-nav").onchange = e => { S.navApp = e.target.value; save("navApp"); };
  $("m-alerts").onclick = async () => { S.alerts = !S.alerts; if (S.alerts && "Notification" in window && Notification.permission === "default") await Notification.requestPermission().catch(() => {}); save("alerts"); renderMore(); };
}

// ------------------------------------------------------------- shell -----
const TABS = [
  ["find", "parking", ["Find", "搵車位"]], ["map", "map", ["Map", "地圖"]],
  ["saved", "saved", ["Saved", "已儲存"]], ["vehicle", "vehicle", ["Vehicle", "車輛"]],
  ["more", "more", ["More", "更多"]],
];
function renderTabs() {
  $("tabs").setAttribute("aria-label", L_("Sections", "主要功能"));
  $("tabs").innerHTML = TABS.map(([id, ic, [en, tc]]) => `<button data-tab="${id}" aria-current="${S.tab === id ? "page" : "false"}">${icon(ic, 23)}${esc(L_(en, tc))}</button>`).join("");
}

// The body carries the screen as data-screen, never data-tab: the click handler
// looks for [data-tab] on every ancestor of what was tapped, and would find the body.
function setTab(id) { if (S.tab !== id) window.scrollTo(0, 0); S.tab = id; document.body.dataset.screen = id; for (const p of document.querySelectorAll(".panel")) p.classList.toggle("on", p.id === "panel-" + id); history.replaceState(null, "", "#" + id); render(); if (id === "map") setTimeout(() => { map && map.invalidateSize(); paintMarkers(); }, 60); }
function render() {
  renderTabs();
  if (S.tab === "find") renderFind(); else if (S.tab === "map") renderMap(); else if (S.tab === "saved") renderSaved(); else if (S.tab === "vehicle") renderVehicle(); else renderMore();
  updateDetailAvailability();
}

// ------------------------------------------------------------ events -----
document.addEventListener("click", async (e) => {
  const b = (sel) => e.target.closest(sel);
  let x;
  if ((x = b("[data-tab]"))) { e.preventDefault(); setTab(x.dataset.tab); return; }
  if (b("#health-refresh")) { loadHealth(true); refresh(true); return; }
  if ((x = b("[data-chartday]"))) { chartDay = +x.dataset.chartday; chartHour = null; $("daychart").innerHTML = dayChartHTML(sheetFor); $("daychart").querySelector(`[data-chartday="${chartDay}"]`)?.focus(); showDayChart(sheetFor); return; }
  if ((x = b("[data-chart-hour]"))) { chartHour = +x.dataset.chartHour; $("daychart").innerHTML = dayChartHTML(sheetFor); $("daychart").querySelector(`[data-chart-hour="${chartHour}"]`)?.focus(); return; }
  if ((x = b("[data-refine]"))) { showRefinement(x.dataset.refine); return; }
  if (b("#feed-summary")) {
    feedExpanded = !feedExpanded;
    $("feed-summary").setAttribute("aria-expanded", feedExpanded);
    $("feed-times").hidden = !feedExpanded;
    return;
  }
  if ((x = b("[data-unhide]"))) { const d = C.DEFAULT_FILTER(); S.filter = { ...S.filter, ...Object.fromEntries(x.dataset.unhide.split(",").filter(k => k in d).map(k => [k, d[k]])) }; save("filter"); rerank(); render(); return; }
  if ((x = b("#use-loc"))) { e.stopPropagation(); S.origin = { type: "current" }; save("origin"); dropDistrictFilter(); S.onboarded = true; save("onboarded"); startGeo(); rerank(); render(); return; }
  if ((x = b("#open-search, #map-search"))) { openSearch("dest"); return; }
  if ((x = b("#open-stations"))) { openSearch("station"); return; }
  if ((x = b("#find-now"))) { S.onboarded = true; save("onboarded"); if (S.origin.type === "current" && S.geo.status !== "ok" && !S.fixed) startGeo(); refresh(true).then(() => { const r0 = recommended(); if (r0) openDetail(r0.id); }); return; }
  if ((x = b("#more"))) { S.limit = (S.limit || 20) + 20; render(); return; }
  if ((x = b("[data-nav]"))) {
    if (x.hasAttribute("data-planner-action")) navigateToParkingOption(x.dataset.nav);
    else navigateTo(x.dataset.nav);
    return;
  }
  if ((x = b("[data-fav]"))) { toggleFav(x.dataset.fav); const id = x.dataset.fav; openDetail(id); return; }
  if ((x = b("[data-share]"))) { shareCP(x.dataset.share); return; }
  if ((x = b("[data-park]"))) { await parkingDialog(x.dataset.park); return; }
  if ((x = b("[data-report]"))) { openChat({ report: x.dataset.report }); return; }
  if ((x = b("#chat-fab"))) { openChat(); return; }
  if ((x = b("#chat-close"))) { closeChat(); return; }
  if ((x = b("#chat-reset"))) { chatReset(); return; }
  if ((x = b("#chat-send"))) { chatSend(); return; }
  if ((x = b("[data-chat-act]"))) { const fn = chat.acts.get(x.dataset.chatAct); if (fn) { const label = x.textContent.trim(); if (x.classList.contains("chip")) chatUserSaid(label); try { fn(); } catch (e) { logError("assistant", e.message || String(e)); chatUnknown(""); } } return; }
  if ((x = b("[data-sendreport]"))) { sendReport(S.reports[+x.dataset.sendreport]); return; }
  if ((x = b("[data-close]"))) { closeSheet(); return; }
  if ((x = b("[data-cp]"))) { openDetail(x.dataset.cp); return; }
  if ((x = b("[data-pick]"))) { pickSearch(x.dataset.pick); return; }
  if ((x = b("[data-act]"))) { const a = x.dataset.act;
    if (a === "chat") openChat(); else if (a === "search") openSearch("dest"); else if (a === "locate") { S.onboarded = true; save("onboarded"); startGeo(); } else if (a === "retry") refresh("all");
    else if (a === "editTrip") editTrip();
    else if (a === "clearTrip") { S.trip = null; save("trip"); render(); $("panel-find").querySelector('[data-act="editTrip"]')?.focus(); }
    else if (a === "moreTrip") { const previous = S.tripLimit; S.tripLimit += 5; render(); document.querySelectorAll(".trip-place")[previous]?.focus(); }
    else if (a === "clearBand") { S.filter = C.applyBand(S.filter, "all"); save("filter"); rerank(); render(); }
    else if (a === "backup") backupCode(); else if (a === "restore") restoreCode(); else if (a === "clearErrors") { S.errors = []; save("errors"); render(); }
    else if (a === "resetFilters") { S.filter = { ...C.DEFAULT_FILTER(), vehicleType: S.filter.vehicleType }; save("filter"); rerank(); render(); }   // the sort is its own row: Nearest stays Nearest
    else if (a === "editSession" && S.session) await parkingDialog(S.session.id, "edit");
    else if ((a === "removePhoto" || a === "endSession") && S.session && !savingSession) {
      const expected = S.session, remove = a === "removePhoto";
      if (await dialog(remove ? { title: L_("Remove parking photo?", "移除泊車相片？"), ok: L_("Remove", "移除"), danger: true } : {
        title: L_("End parking session?", "結束泊車紀錄？"),
        text: L_("This deletes your parking notes and photo.", "本次泊車嘅位置備註及相片將會刪除。"),
        ok: L_("End", "結束"), danger: true
      })) {
        await changeParkingSession(expected, remove ? removeParkingPhoto : endSession);
        render();
      }
    }
    else if (a === "clearSearches") { S.searches = []; save("searches"); render(); }
    else if (a === "addVehicle") openVehicleEditor(null);
    else if (a === "clearCache") toast(await IDB.clear() ? L_("Cache cleared", "已清除快取") : L_("Could not clear cache", "未能清除快取"));
    else if (a === "shareReports") { const text = S.reports.map(r => `${r.kind} · ${r.id} · ${new Date(r.at).toISOString()}\n${r.details}`).join("\n\n"); if (navigator.share) navigator.share({ text }).catch(() => {}); else navigator.clipboard?.writeText(text).then(() => toast(L_("Copied", "已複製"))); }
    return; }
  if ((x = b("[data-pin]"))) { const f = S.favs.find(f => f.id === x.dataset.pin); if (f) { f.pinned = !f.pinned; save("favs"); render(); } return; }
  if ((x = b("[data-watch]"))) { const f = S.favs.find(f => f.id === x.dataset.watch); if (f) { f.watch = !f.watch; if (f.watch && !S.alerts) { S.alerts = true; save("alerts"); if ("Notification" in window) Notification.requestPermission().catch(() => {}); } save("favs"); render(); } return; }
  if ((x = b("[data-unfav]"))) { S.favs = S.favs.filter(f => f.id !== x.dataset.unfav); save("favs"); render(); return; }
  if ((x = b("[data-goplace]"))) { const p = S.places.find(y => y.id === x.dataset.goplace); if (p) { S.origin = { type: "place", place: { title: p.label, subtitle: "", coordinate: p.coordinate, kind: "saved" } }; save("origin"); rerank(); setTab("find"); } return; }
  if ((x = b("[data-delplace]"))) { S.places = S.places.filter(p => p.id !== x.dataset.delplace); save("places"); render(); return; }
  if ((x = b("[data-addplace]"))) { const role = x.dataset.addplace; openSearch({ pick: (place) => { const label = role === "home" ? L_("Home", "屋企") : role === "work" ? L_("Work", "公司") : place.title; S.places = S.places.filter(p => role === "custom" || p.role !== role); S.places.push({ id: "p" + Date.now(), label, role, coordinate: place.coordinate }); save("places"); render(); } }); return; }
  if ((x = b("[data-gosearch]"))) { pickSearch("search:" + x.dataset.gosearch); return; }
  if ((x = b("[data-editveh]"))) { openVehicleEditor(S.vehicles.find(v => v.id === x.dataset.editveh)); return; }
  if ((x = b("[data-useveh]"))) { S.activeVehicleId = x.dataset.useveh; save("activeVehicleId"); S.filter.vehicleType = vehicle().type; save("filter"); rerank(); render(); return; }
  if ((x = b("[data-delveh]"))) { const dv = S.vehicles.find(v => v.id === x.dataset.delveh); if (!(await dialog({ title: L_("Delete this vehicle?", "刪除呢架車？"), text: dv?.nickname || "", ok: L_("Delete", "刪除"), danger: true }))) return; S.vehicles = S.vehicles.filter(v => v.id !== x.dataset.delveh); if (S.activeVehicleId === x.dataset.delveh) S.activeVehicleId = S.vehicles[0]?.id || null; save("vehicles"); save("activeVehicleId"); rerank(); render(); return; }
  if ((x = b(".switch"))) { x.setAttribute("aria-checked", x.getAttribute("aria-checked") !== "true"); return; }
  if ((x = b("#scrim"))) { closeSheet(); return; }
  if ((x = b("#map-here"))) { if (map) { const c = map.getCenter(); S.origin = { type: "place", place: { title: L_("Map area", "地圖呢一區"), subtitle: "", coordinate: C.clampHK({ lat: c.lat, lng: c.lng }), kind: "mapArea" } }; save("origin"); rerank(); render(); toast(L_("Using the map centre as start", "已經用地圖中心做起點")); } return; }
  if ((x = b("#map-locate"))) { const o = originPoint(); if (o && map) mapCentreOn(o, 16); else startGeo(); return; }
});
document.addEventListener("keydown", e => {
  if (refine.open) return;
  if (e.key === "Escape") { if (!$("dlg").hidden) closeDialog(null); else if (chat.open) closeChat(); else if ($("search").classList.contains("on")) closeSearch(); else if (!$("sheet").hidden) closeSheet(); return; }
  if (e.key === "Tab") { if (!$("dlg").hidden) trapTab($("dlg"), e); else if (chat.open) trapTab($("chat"), e); else if (!$("sheet").hidden) trapTab($("sheet"), e); }
});
window.addEventListener("online", () => { S.online = true; if (search) updateSearch(); toast(L_("Back online", "已重新連線")); refresh(true); });
window.addEventListener("offline", () => { S.online = false; if (search) updateSearch(); render(); });
document.addEventListener("visibilitychange", () => { if (!document.hidden) { S.now = Date.now(); refresh(false); } });
window.addEventListener("hashchange", () => {
  const h = location.hash.slice(1);
  if (h.startsWith("cp/")) {
    const id = decodeURIComponent(h.slice(3));
    if (sheetFor !== id || $("sheet").hidden) openDetail(id);
  } else if (TABS.some(t => t[0] === h) && h !== S.tab) setTab(h);
});
// -------------------------------------------------------------- boot -----
(async function init() {
  document.documentElement.lang = S.lang === "en" ? "en-HK" : "zh-HK";
  const h = location.hash.slice(1);
  if (TABS.some(t => t[0] === h)) S.tab = h;
  if (!TABS.some(t => t[0] === S.tab)) S.tab = "find";
  for (const p of document.querySelectorAll(".panel")) p.classList.toggle("on", p.id === "panel-" + S.tab);
  document.body.dataset.screen = S.tab; chatLabels();
  $("chat-in").addEventListener("keydown", e => { if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); chatSend(); } });   // Enter sends; an IME's Enter commits the characters instead
  render();
  // Install offline support before waiting on location or either government feed.
  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    navigator.serviceWorker.register("sw.js").then(reg => {
      reg.addEventListener("updatefound", () => {
        const worker = reg.installing;
        worker?.addEventListener("statechange", () => {
          if (worker.state === "installed" && navigator.serviceWorker.controller) {
            toast(L_("Update ready. Reopen the app to use it.", "有更新，重開 app 即可使用。"));
          }
        });
      });
    }).catch(error => logError("sw.js", error.message));
  }
  if (S.origin.type === "current" && !S.fixed && S.onboarded) startGeo();   // first run explains before the permission prompt
  if (S.session) scheduleReminder();
  setInterval(() => { if (!document.hidden) refresh(false); }, REFRESH.vacancy);
  setInterval(() => {
    if (!document.hidden && (S.tab === "find" || S.tab === "map" || sheetFor)) {
      rerank(); render();
    }
  }, 30e3);
  await refresh(false);
  checkArrival();   // reopening the app inside the car park you drove to counts as arriving
  if (h.startsWith("cp/")) openDetail(decodeURIComponent(h.slice(3)));
  else if (qs.get("cp")) openDetail(qs.get("cp"));
})();
