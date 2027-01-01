// Service worker for 搵車位 / Car Park HK.
//
// What it caches: the app shell (HTML, JS, CSS, Leaflet, icons) and the bundled
// data snapshots, so the app opens instantly and offline. What it never caches:
// the live government feeds, map tiles and address search — those are network
// only, and the page itself keeps the last successful feed in IndexedDB with
// its timestamp for offline display.
//
// Bump VERSION whenever any shell file changes; our old cache is dropped on
// activate and the page is told an update is ready.
const VERSION = "2027-01-01a";
// Every cache this app has made starts with this, back to the first version
// (5 Sep 2026). Keep it when renaming anything, or old caches are never cleaned.
const CACHE_PREFIX = "carpark-shell-";
const SHELL = `${CACHE_PREFIX}${VERSION}`;
const SHELL_FILES = [
  "./", "./index.html", "./mobile.css", "./icons.js", "./icons/harbour.svg", "./app.js", "./core.js", "./trip.js", "./offers.js", "./forecast.js", "./stations.js", "./manifest.json",
  "./vendor/leaflet.js", "./vendor/leaflet.css",
  "./vendor/images/marker-icon.png", "./vendor/images/marker-icon-2x.png", "./vendor/images/marker-shadow.png",
  "./vendor/images/layers.png", "./vendor/images/layers-2x.png",
  "./data/osm_carparks.json", "./data/osm_entrances.json", "./data/curated_carparks.json", "./data/carparks.json", "./data/meter_zones.json",
  "./data/holidays.json", "./data/district_fixes.json",
  "./icons/icon-192.png", "./icons/icon-512.png", "./icons/icon-maskable-512.png", "./icons/apple-touch-icon.png",
];
const shellURLs = new Set(SHELL_FILES.map(path => new URL(path, self.location.href).href));
const historyPath = new URL("./data/patterns/", self.location.href).pathname;

// Straight from the server, never the browser's own copy: GitHub Pages lets a
// browser keep a file for 10 minutes, so a phone that opened the app just
// before a publish packed the old app.js into the new version and stayed on it.
self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    const request = path => new Request(path, { cache: "reload" });
    const required = SHELL_FILES.filter(path => !path.startsWith("./data/"));
    const snapshots = SHELL_FILES.filter(path => path.startsWith("./data/"));
    // Keep the release together. Missing supplemental data can be fetched
    // later and must not prevent the phone from installing a working shell.
    await cache.addAll(required.map(request));
    await Promise.allSettled(snapshots.map(path => cache.add(request(path))));
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    // Only our own old caches. Cache storage belongs to the whole origin, and
    // agsm26.github.io also hosts GoHK (/gohk/, caches "gohk-…"): deleting every
    // name but ours wiped GoHK's offline copy on each of our updates, so a rider
    // with no signal opened it to a bare "Offline" page.
    for (const k of await caches.keys()) if (k.startsWith(CACHE_PREFIX) && k !== SHELL) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener("message", (e) => {
  if (e.data === "SKIP_WAITING") self.skipWaiting();
});

async function serve(request, key, history) {
  const cache = await caches.open(SHELL);
  const cached = await cache.match(key);
  // Replacing app.js and core.js independently can break imports on the
  // next launch. Only a complete new worker install replaces cached code.
  if (cached && !history) return cached;

  // Hourly observations change independently of app releases.
  let response;
  try {
    response = await fetch(request, { cache: "no-cache" });
  } catch {
    return cached || new Response("Offline", { status: 503 });
  }
  if (!response.ok) return cached || response;
  await cache.put(key, response.clone()).catch(() => {});
  return response;
}

self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  // Keep search coordinates out of the shared cache keys.
  url.search = "";
  url.hash = "";
  // The dashboard handles offline status itself. Never serve an old report as a new check.
  if (url.pathname === historyPath + "status.json") return;
  const history = url.pathname.startsWith(historyPath);
  if (history || shellURLs.has(url.href)) e.respondWith(serve(e.request, url.href, history));
});
