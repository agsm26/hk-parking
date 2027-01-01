# 搵車位 · Car Park HK (web app)

> **Personal use only.** You are welcome to install this on your own phone and
> tinker with it. Commercial use of any kind (selling it, running it as a
> service, using it to promote a business) is not permitted without written
> permission. See [LICENSE.md](LICENSE.md). Data shown comes from third parties
> and may be wrong; always check the signs at the car park.

A Home Screen web app for finding a Hong Kong car park with spaces right now.
Installs on iPhone and Android from the browser, never expires, needs no
account and costs nothing to run: it is static files on GitHub Pages reading
public feeds directly.

## V3.1 on your phone

Search for a destination or tap **Find now**. The three buttons below the
shortcuts open **Sort & filter**. Choose parking options, sort order and
distance, then tap **Apply** to update both Find and Map. Close the sheet
to discard changes. Tap the update time beside **Top pick** to see the
separate car park and meter timestamps.

Tap **V3.1** in the header or open [More](https://agsm26.github.io/hk-parking/?tab=more).
**App health** shows the build, feed updates on this device, the latest
published collector report and directory dates. Times are in Hong Kong time.
**Refresh** checks the data without starting a job. When planning a stay, each
location shows how many comparable days are available for the arrival hour.

```
index.html      shell + styles          app.js   screen logic (fetch, store, draw)
mobile.css      responsive layouts      icons.js   inline SVG icons
core.js         parking and search logic, unit-tested with `node --test tests/*.test.mjs`
sw.js           offline shell + data    manifest.json / icons/   Home Screen install
data/           osm_carparks.json, osm_entrances.json, curated_carparks.json
vendor/         Leaflet 1.9.4 (BSD), self-hosted so nothing loads from a CDN
make-icons.py   redraws the icons (pure Python, no dependencies)
```

## Data

| Source | Endpoint | Used for |
|---|---|---|
| Transport Department one-stop feed | `api.data.gov.hk/v1/carpark-info-vacancy` (`data=info` in en_US and zh_TW every 6 h; `data=vacancy` every 60 s while open) | live spaces per vehicle class |
| Transport Department meters | `resource.data.one.gov.hk/td/psiparkingspaces/…` (bays daily, occupancy every 2 min) | on-street meter sections |
| Lands Department basemap (CSDI portal) | `mapapi.geodata.gov.hk/gs/api/v1.0.0/xyz/basemap/...` and `label/hk/{tc,en}` tiles | the map (free government service; OpenStreetMap tiles as automatic fallback) |
| Address Lookup Service (OGCIO) | `www.als.gov.hk/lookup?q=…` | online address search by building, estate or street name, in Chinese or English |
| OpenStreetMap (ODbL) | bundled `data/osm_carparks.json`, `osm_entrances.json`; optional Nominatim search | other car park locations, vehicle entrances and a fallback for online place search |
| Transport Department directories | bundled `data/meter_zones.json` and `data/carparks.json` | meter locations on first launch and a bilingual car park directory during outages |
| Operator and government sources | bundled `data/curated_carparks.json` | tariffs, hours, phone numbers and entrance guidance with source and check date |
| 1823 holiday calendar | `www.1823.gov.hk/common/ical/en.json`, bundled as `data/holidays.json` | public holidays, for opening hours and rates that differ on them (`refresh_data.py --holidays`) |
| District boundaries (OpenStreetMap) | via `enrich_osm.py`: a district for every OpenStreetMap car park, and `data/district_fixes.json` | the district filter; corrects the few feed car parks filed under the wrong district |

All government endpoints send `Access-Control-Allow-Origin: *`, so the browser
reads them directly. Feed failures are kept in a ten-entry log under More ▸ Diagnostics.
Car park and meter updates have separate timestamps and retain separate last
successful readings in IndexedDB. The list and map identify which feed failed.
A reading older than an hour is "no live data", including in detail and chat.
Meter readings use the source file's Last-Modified time. A failed download,
missing timestamp or older file preserves the existing readings and their age.
The December 29, 2026 government directory update covers 586 car parks and
17,634 private-car bays in 1,124 meter zones. The separate OpenStreetMap
directory dates from September. Operator facts retain individual check dates.

Typing a destination searches bundled bilingual landmarks, districts and known
car parks. Selecting **Search HK addresses online** submits the query to the
government address service. If it fails or finds no match, **Search OpenStreetMap
instead** submits one Hong Kong-bounded search to Nominatim. The app keeps
short-lived online results in memory and excludes queries from its diagnostic log.

Refresh everything with one command, every few months:

```bash
python3 refresh_data.py --parking # only the two Transport Department directories
python3 refresh_data.py       # calendar, parking directories, OpenStreetMap and report
python3 refresh_data.py --check   # report only
```

`refresh_parking.mjs` checks for duplicate IDs, missing translations and
unexpected drops in coverage before replacing the directories. Run the Node
tests before publishing to check the two files belong to the same refresh.
The full `refresh_data.py` also reads height, capacity, hours and operator tags from OpenStreetMap
(`enrich_osm.py`), then lists the operator facts older than 180 days so you know
which pages to re-read by hand. It never edits `curated_carparks.json`. Each
record comes from the cited source and carries a check date.

To rebuild the OpenStreetMap car park list itself (new car parks, not just new
tags), run the native project's `Scripts/build_osm_carparks.py` and copy the
three JSON files into `data/`, then run `refresh_data.py` again.

Phones only pick up a change when `sw.js` and `app.js` carry a new version.
`publish.py` stamps one for you (it runs `bump.py`) whenever it publishes a file
the app loads; run `python3 bump.py` yourself only when uploading by hand.

## Backup parking, entrances and EV bays

Find and the recommended car park’s details show a backup when another car
park reports spaces and matches the active filters. The app reassesses the
chosen car park before opening navigation. If the first choice fills up, the
next refresh updates the recommendation and backup.

The Entrance section gives the published approach street, source and check
date where available. Hopewell Centre and Times Square have street-level
guidance. Both use approximate navigation pins. A verified entrance pin
requires a source for the gate’s coordinates as well as the approach street.
An OpenStreetMap pin is shown as mapped. When several mapped entrances are
nearby, navigation uses the car park’s approximate location.

EV details show listed charger facilities, EV bay totals, and the age of
reported vacancies. The feed provides no charger operating status. A vehicle
profile that requires charging only gets recommendations with a listed
charger, and sites reporting zero EV spaces are excluded.

## Plan a stay

Choose **Plan a stay** on Find and enter arrival and departure in Hong Kong
time. The comparison sorts nearby private-car estimates for the whole stay.
It accounts for partial billing units, overnight rates, published holidays
and meter limits when those rules are known. Live counts remain on the Find
cards and use the current feed. An expired plan drops out of Find after
the planned departure.

The planner shows conditional mall offers when the published conditions apply
to the planned day. The details include the recorded allowance, spending
rules, source and check date. It flags older terms for rechecking. The standard
tariff estimate and its sort order stay independent of these offers because
receipt eligibility and discounted billing need confirmation at the mall.

## While parked and MTR transfers

Saved shows the elapsed time and an estimated private-car bill using the rate
card saved when the session began. Where a tariff gives a reliable next
billing increment, Saved counts down to it. Floor or zone, bay and entrance
notes stay on the device during an active session. An optional photo is resized
and saved locally. Ending or replacing the session clears the photo and spot
details. The text backup leaves out the photo.

Use **Park near an MTR station** on Find to compare eligible car parks around
one of seven pilot stations. Distances are straight-line estimates. Walking
directions open in your maps app and use approximate station locations.
Station exits, pedestrian access and transfer discounts require confirmation.

## Historical availability

`.github/workflows/patterns.yml` requests checks at minutes 13 and 43 of
every hour. GitHub can delay or skip runs. `collect_patterns.mjs`
keeps the first fresh report for each private-car parking location per Hong
Kong date and hour. The second run fills gaps from the first. Confirmed public
holidays and dates outside the bundled holiday calendar are excluded. Meter
history needs a recent CSV timestamp and complete sensor coverage for the
street section. Each feed has up to three attempts with 5 and 10 second
waits. A retry rechecks both timestamps against the same hour boundary.

```
data/patterns/index.json       Ordered IDs and available day-type/hour files
data/patterns/<0-2>-<hh>.json   Rolling averages and dated space/no-space observations
data/patterns/status.json      Last recorded feed check, trigger and archive freshness
```

The planned comparison shows historical availability up to 14 days ahead
when there are at least four comparable dated observations in the preceding
56 days and the most recent is no more than 14 days old. It shows the number
of comparable days, the last observation date and whether confidence is low
or moderate. Public holidays and older undated archives do not provide an
arrival estimate. The separate Typical day chart uses recent rolling averages.

Run `node collect_patterns.mjs --dry` to inspect collection without writing data.
The `patterns` workflow runs from `main`. It fails if the calendar is missing
or neither feed supplies fresh same-hour readings. Missing dated observations
or history older than 72 hours fail the check on ordinary days. On a confirmed
holiday this produces a warning and leaves regular history unchanged.
The status file records new samples and the first scheduled check each hour.
`lastScheduledAt` preserves the most recent published automatic check through
release and manual checks. `latestObservation` measures actual history.
`hoursLast24` counts distinct hours with observations in the check's hour
and the previous 23. Each feed records its own coverage, retry count, source
time and reason for missing data. If both feeds fail, inspect that run's
log. The last good published report stays in place. GitHub can disable scheduled
workflows after 60 days of inactivity. Use **Actions → patterns → Enable
workflow** if this happens.

Collection also runs on pushes to `main` that update the collector, workflow,
parking logic, holiday calendar or meter index. Observations are saved even while GitHub Pages is disabled.
When Pages is enabled on `agsm26/hk-parking`, each successful collector push
requests a branch-based Pages build. A manual run on `main` also requests a build, including when the
collector already sampled that hour. Check both the workflow run and the
corresponding dated slice on the live Pages site when verifying collection.

## Cost for your stay

Sorting by Cheapest asks how long you'll stay (1, 2, 3, 4 or 8 hours) and
ranks by what that stay costs from now; each car park's page shows the same
for every length. `stayCost` in `core.js` charges each started unit at the rate
in force when it starts (time of day, weekday or public holiday, and how long
you've been parked, for "first two hours $11 per half hour, then $16.5"), adds
any minimum charge, and takes a day, night or 24-hour flat rate instead when
the whole stay fits inside one. Meters charge per 15 minutes, are free outside
their hours, and a stay longer than the meter allows is shown as such and
sorted last.

Only 27 feed car parks publish structured prices; for the others `readTariff`
reads the operator's price text (the Transport Department, LCSD and estate
templates, in English or Chinese). It reads only private-car prices, leaves out
monthly, valet and EV-concession rates, and gives up rather than guess when a
car price can't be placed. Where a text lists several prices for the same
hours (one text for several car parks) it takes the dearest, so totals err
high. Totals read from text show as "about"; mixtures such as a day park and
then hours after it aren't tried. In October 2026 this covered 254 text
tariffs; 4 had no private-car price and 165 OpenStreetMap car parks say only
"paid parking".

## Assistant

The chat icon beside the version or **More ▸ Ask or report** opens an assistant
that answers plain questions about a car park and takes error reports. There
is no model and no server behind it: `chatIntents` in `core.js` reads the
message for what is asked (fees, height limit, hours, EV charging, spaces now,
typical hour, nearest spaces, or one of twenty questions about the app) in
English or Cantonese, `chatPickCarPark` finds the car park named (one clear
winner, or a short list to choose from, never a guess), and `chatFacts`
composes the answer from the record already on the phone, so it works offline.
A question without a name is taken to be about the car park last discussed or
the one open on screen. An error report walks through which car park, what is
wrong, details and confirm, then is saved under More ▸ My issue reports and,
if the user chooses, opened as the usual prefilled GitHub issue (label `bug`;
unanswered questions go the same way with label `question`). The detail
sheet's Report button starts the same flow with the car park filled in.

## Test locally

```bash
node --test tests/*.test.mjs             # logic (also runs in GitHub Actions)
python3 -m http.server 8766              # then open http://localhost:8766/
python3 publish.py --check               # what differs between this folder and GitHub (changes nothing)
python3 check_deploy.py                  # every file on GitHub, live version
node collect_patterns.mjs --dry          # what the hourly history job would record
```

Query parameters for QA: `?lat=22.3193&lng=114.1694` fixes the position (skips
GPS; London `?lat=51.5&lng=-0.13` shows the outside-Hong-Kong state),
`?lang=en|tc`, `?tab=map|saved|vehicle|more`, `?cp=<id>` opens a detail.
Geolocation needs https or localhost.

Run the browser regression suites with Python Playwright and Chromium installed.
The suites intercept requests with local fixtures and run without external services.

```bash
python3 -B -m unittest discover -s tests -p 'browser_*_test.py' -v
```

## Publish (free, GitHub Pages)

See DEPLOY.md. Short version: public repo `agsm26/hk-parking`, Pages from
`main`, `https://agsm26.github.io/hk-parking/` on the phone, Share ▸ Add to Home
Screen. This Google Drive folder is where both accounts edit; `python3
publish.py` publishes it to GitHub and brings back anything pushed to GitHub
from elsewhere, so the two never drift apart.

## Licence

Personal, non-commercial use only; see [LICENSE.md](LICENSE.md). OpenStreetMap
files stay under ODbL, Leaflet is BSD, government data follows DATA.GOV.HK terms.

## Limits

- Live counts exist only where the operator publishes; Swire, Wharf and
  Hongkong Land malls are information only.
- The feed's open/closed flag is fixed, not "right now": in October 2026 it
  said CLOSED for 212 of 581 car parks all day (Airport Car Park 1, apm, MOKO)
  while their counts kept moving. The app reads CLOSED as "hours not
  confirmed"; only OPEN and published opening hours decide open or shut.
- Filters never hide parking silently: Malls narrows the car parks but leaves
  street meters to the Meters tile, a district chosen in search lasts only for
  that search, and when filters hide spaces much nearer than anything shown
  (over 500 m away) the Find screen says which filters and offers to show them.
- Distances are straight-line; there is no routing engine in the browser. The
  list footer and each detail say so.
- The parking reminder fires only while the app is open (iOS gives web apps no
  background timers). Real push reminders would need a small server.
- Where you park is remembered on the device (a small count per car park) and
  nudges the ranking; it is recorded only when you start a parking session.
- After you tap Navigate, the app offers to start the session if the phone
  reaches that car park while the app is open. It asks once, then forgets.
- Favourites and vehicles live in one browser on one phone. More ▸ Backup
  produces a code that Restore reads on another device, or in the Home Screen
  app after saving in Safari.
- Issue reports and questions are saved on the phone and can be sent as a
  prefilled GitHub issue on the repository; nothing is sent automatically. The
  assistant answers only from the data on the phone; it is not a language model.
