"""Run with python3 tests/browser_parking_test.py (Playwright >= 1.45 and Chromium).

All requests are fulfilled locally. The app's real timers, IndexedDB, Leaflet,
ranking and rendering run in a fresh browser context for each case.
"""
import json
from email.utils import formatdate
from pathlib import Path
import shutil
import unittest
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
START = "2026-08-31 16:37:16"  # Amoy Plaza vacancy fixture, Hong Kong time
FIND = "http://127.0.0.1/?lang=en&lat=22.3247&lng=114.21675"
PARK = '#panel-find .card[data-cp="12"]'
METER = '#panel-find .card[data-cp^="meter:"]'
METER_INFO = """ParkingSpaceId,Street,Latitude,Longitude,VehicleType
10006A,TEST ROAD,22.325,114.21675,A
"""


def fixture(name):
    rows = json.loads((ROOT / "tests" / f"fixture_{name}.json").read_text(encoding="utf-8"))
    return {row["park_Id"]: row for row in rows["results"]}


class ParkingBrowserCase(unittest.TestCase):
    service_workers = "block"

    @classmethod
    def setUpClass(cls):
        playwright = sync_playwright().start()
        cls.addClassCleanup(playwright.stop)
        cls.browser = playwright.chromium.launch(executable_path=shutil.which("chromium"))
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        self.info = {"en_US": fixture("info_en"), "zh_TW": fixture("info_tc")}
        self.vacancy = fixture("vacancy")
        self.ids = ["12"]
        self.reading = self.vacancy["12"]["privateCar"][0]
        self.bundled = {}
        self.meter_info = METER_INFO
        self.meter = "O"
        self.meter_headers = {"Last-Modified": "Mon, 31 Aug 2026 08:37:16 GMT"}
        self.outage = None
        self.errors = []
        context = self.browser.new_context(
            viewport={"width": 390, "height": 844}, service_workers=self.service_workers, reduced_motion="reduce"
        )
        self.addCleanup(context.close)
        context.route("**/*", self.respond)
        self.addCleanup(context.unroute_all, behavior="wait")
        self.page = context.new_page()
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))
        self.page.clock.install(time=START.replace(" ", "T") + "+08:00")
        self.car_status = self.page.locator('#panel-find [data-feed-status="carparks"]')
        self.meter_status = self.page.locator('#panel-find [data-feed-status="meters"]')

    def tearDown(self):
        self.assertEqual(self.errors, [])

    def respond(self, route):
        url = urlsplit(route.request.url)
        if url.hostname == "127.0.0.1":
            if url.path.startswith("/data/"):
                # Isolate the selected feed records from bundled parks and history.
                return route.fulfill(json=self.bundled.get(url.path, {}))
            return route.fulfill(path=ROOT / (url.path.lstrip("/") or "index.html"))
        if url.hostname == "mapapi.geodata.gov.hk":
            return route.fulfill(path=ROOT / "vendor/images/marker-icon.png")
        if url.hostname == "api.data.gov.hk":
            query = parse_qs(url.query)
            if query["data"] == ["info"]:
                rows = self.info[query["lang"][0]]
            elif self.outage in ("carparks", "both"):
                return route.fulfill(status=503)
            else:
                rows = self.vacancy
            return route.fulfill(json={"results": [rows[key] for key in self.ids]})
        if url.hostname == "resource.data.one.gov.hk":
            if url.path.endswith("/parkingspaces.csv"):
                return route.fulfill(body=self.meter_info)
            if self.outage in ("meters", "both"):
                return route.fulfill(status=503)
            return route.fulfill(headers=self.meter_headers, body="ParkingSpaceId,ParkingMeterStatus,OccupancyStatus\n"
                                      f"10006A,N,{self.meter}\n")
        self.errors.append("Unexpected request: " + url.hostname)
        route.abort()

    def open_find(self):
        self.meter_headers["Last-Modified"] = formatdate(self.page.evaluate("Date.now()") / 1000, usegmt=True)
        self.page.goto(FIND)
        expect(self.car_status).to_contain_text("Car parks · Updated")
        expect(self.meter_status).to_contain_text("Meters · Updated")

    def refine_find(self, group, *choices):
        self.page.locator(f'#panel-find [data-refine="{group}"]').click()
        dialog = self.page.locator("dialog#refine")
        expect(dialog).to_be_visible()
        for selector in choices:
            dialog.locator(selector).click()
        dialog.locator("#refine-apply").click()
        expect(dialog).to_be_hidden()


class ParkingTest(ParkingBrowserCase):
    def test_full_only_does_not_recommend_or_navigate(self):
        self.reading.update(vacancy=0, vacancyEV=0)
        self.open_find()
        expect(self.page.locator("#panel-find .card .lv-full")).to_have_count(2)
        expect(self.page.get_by_text("No confirmed spaces match your filters.")).to_be_visible()
        expect(self.page.locator("#panel-find .rec, #panel-find [data-nav]")).to_have_count(0)
        self.reading["lastupdate"] = "2026-08-31 16:30:16"
        self.page.locator("#find-now").click()
        expect(self.page.locator(PARK + " .fresh.recent")).to_be_visible()
        expect(self.page.locator("#sheet")).to_be_hidden()

    def test_stale_ev_chat_does_not_claim_free_bays(self):
        self.reading["lastupdate"] = "2026-08-31 14:37:16"
        self.open_find()
        expect(self.page.locator(PARK + " .fresh.stale")).to_be_visible()
        expect(self.page.locator("#panel-find .rec")).to_have_count(0)
        self.page.locator("#chat-fab").click()
        self.page.locator("#chat-in").fill("EV charging at Amoy Plaza?")
        self.page.locator("#chat-send").click()
        reply = self.page.locator("#chat-log .bot .bubble").last
        expect(reply).to_contain_text("Amoy Plaza")
        expect(reply).to_contain_text("Charger listed")
        expect(reply).to_contain_text("Charger operating status unavailable")
        expect(reply).to_contain_text("live availability unknown")
        expect(reply).not_to_contain_text("free now")

    def test_alternatives_obey_distance_and_meter_filters(self):
        self.reading.update(vacancy=0, vacancyEV=0)
        self.meter = "V"
        # The closest alternative is a meter, 27 is 145 m away and 30 is 680 m away.
        for key, lat in [("27", 22.326), ("30", 22.3308)]:
            self.ids.append(key)
            for rows in self.info.values():
                rows[key].update(latitude=lat, longitude=114.21675)
            self.vacancy[key]["privateCar"][0]["lastupdate"] = START
        self.open_find()
        expect(self.page.locator(METER + " .lv-limited")).to_be_visible()
        expect(self.page.locator('#panel-find .card[data-cp="30"] .lv-available')).to_be_visible()
        self.refine_find("filters", '[data-chip="streetMeters"]', '[data-band="b250"]')
        self.page.locator(PARK).click()
        alternatives = self.page.locator("#sheet .card[data-cp]")
        expect(alternatives).to_have_count(1)
        expect(alternatives).to_have_attribute("data-cp", "27")

    def test_partial_outage_does_not_refresh_the_other_feed_timestamp(self):
        self.open_find()
        self.outage, self.meter = "carparks", "V"
        self.page.clock.fast_forward(121_000)
        expect(self.car_status).to_contain_text("Update failed · last received 2 min ago")
        expect(self.meter_status).to_contain_text("Updated")
        expect(self.page.locator(METER + " .lv-limited")).to_be_visible()
        expect(self.page.locator(PARK + " .badge b")).to_contain_text("138")

        self.outage = "meters"
        self.reading["vacancy"] = 23
        self.page.clock.fast_forward(121_000)
        expect(self.meter_status).to_contain_text("Update failed · last received 2 min ago")
        expect(self.car_status).to_contain_text("Updated")
        expect(self.page.locator(PARK + " .badge b")).to_contain_text("23")
        expect(self.page.locator(METER + " .lv-limited")).to_be_visible()
        self.page.locator('#tabs [data-tab="map"]').click()
        expect(self.page.locator('#map-top [data-feed-status="meters"]')).to_contain_text("Update failed")
        expect(self.page.locator('#map-top [data-feed-status="carparks"]')).to_contain_text("Updated")

        # A reload with both feeds down must retain independent receipt times.
        self.outage = "both"
        self.page.goto(FIND)
        expect(self.car_status).to_contain_text("Update failed · last received")
        expect(self.car_status).to_contain_text("sec ago")
        expect(self.meter_status).to_contain_text("Update failed · last received 2 min ago")
        expect(self.page.locator(PARK + " .badge b")).to_contain_text("23")
        expect(self.page.locator(METER + " .lv-limited")).to_be_visible()

    def test_open_details_age_and_refresh_in_place(self):
        self.open_find()
        self.page.locator(PARK).click()
        sheet = self.page.locator("#sheet")
        badge = sheet.locator(".badge.large")
        vehicle = sheet.locator(".dl .badge").first
        expect(badge).to_contain_text("138")
        expect(vehicle).to_contain_text("138")
        pane = sheet.locator("#minimap .leaflet-map-pane").element_handle()
        expect(sheet.locator("[data-close]")).to_be_focused()
        share = sheet.locator("[data-share]")
        share.focus()
        sheet.evaluate("el => el.scrollTop = 150")

        self.meter = "V"
        self.meter_headers["Last-Modified"] = "Mon, 31 Aug 2026 09:38:16 GMT"
        self.page.clock.fast_forward(61 * 60_000)
        options = sheet.locator("[data-detail-alternatives]")
        alternative = sheet.locator('.card[data-cp^="meter:"]')
        expect(alternative).to_be_visible()
        expect(options).to_contain_text("No live data here")
        expect(badge).to_contain_text("no live data")
        expect(vehicle).to_contain_text("no live data")
        expect(sheet.locator("[data-detail-freshness] .fresh.stale")).to_be_visible()
        self.reading.update(vacancy=17, lastupdate="2026-08-31 17:39:16")
        self.page.clock.fast_forward(61_000)
        expect(badge).to_contain_text("17")
        expect(vehicle).to_contain_text("17")
        expect(options).not_to_contain_text("No live data here")
        expect(options).to_contain_text("Backup parking")
        expect(alternative).to_be_visible()
        expect(sheet.locator("[data-detail-freshness] .fresh.live")).to_be_visible()
        expect(share).to_be_focused()
        self.assertEqual(sheet.evaluate("el => el.scrollTop"), 150)
        self.assertTrue(pane.evaluate("el => el.isConnected"))


if __name__ == "__main__":
    unittest.main()
