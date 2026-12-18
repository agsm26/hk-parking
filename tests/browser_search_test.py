"""python3 tests/browser_search_test.py — requires Playwright and Chromium.

Every request is intercepted. No queries or location data leave the test.
"""
from pathlib import Path
import shutil
import time
import unittest
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
ALS = "www.als.gov.hk"
OSM = "nominatim.openstreetmap.org"
ADDRESS = {"SuggestedAddress": [{"Address": {"PremisesAddress": {
    "GeospatialInformation": [{"Latitude": "22.2849", "Longitude": "114.1582"}],
    "EngPremisesAddress": {"BuildingName": "INTERNATIONAL FINANCE CENTRE MALL"},
}}}]}
PARK = {"display_name": "Victoria Park, Wan Chai District, Hong Kong Island, Hong Kong",
        "lat": "22.2824022", "lon": "114.1887806"}


class SearchTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        playwright = sync_playwright().start()
        cls.addClassCleanup(playwright.stop)
        cls.browser = playwright.chromium.launch(executable_path=shutil.which("chromium"))
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        self.calls, self.errors, self.pending = [], [], []
        self.context = self.browser.new_context(service_workers="block", viewport={"width": 375, "height": 700})
        self.addCleanup(self.context.close)
        self.context.route("**/*", self.respond)
        self.page = self.context.new_page()
        self.page.on("pageerror", lambda e: self.errors.append(str(e)))
        self.box = self.page.locator("#q")
        self.local = self.page.locator('[data-pick^="landmark:"]')
        self.remote = self.page.locator('[data-pick^="maps:"]')
        self.fallback = self.page.locator("#q-osm")

    def tearDown(self):
        self.assertEqual(self.errors, [])

    def respond(self, route):
        u = urlsplit(route.request.url)
        if u.hostname == "127.0.0.1":
            if u.path.startswith("/data/"):
                return route.fulfill(json={})
            return route.fulfill(path=ROOT / (u.path.lstrip("/") or "index.html"))
        if u.hostname in ("resource.data.one.gov.hk", "api.data.gov.hk"):
            return route.fulfill(json={"results": []})
        if u.hostname not in (ALS, OSM):
            self.errors.append("Unexpected network request to " + u.hostname)
            return route.abort()
        query = parse_qs(u.query)
        value = query["q"][0]
        self.calls.append((u.hostname, query, time.monotonic()))
        if value == "OutageTest":
            return route.fulfill(status=503)
        if u.hostname == ALS:
            if value == "Deferred":
                self.pending.append(route)
                return
            return route.fulfill(json=ADDRESS if value == "8 Finance Street" else {"SuggestedAddress": []})
        far = {"display_name": "Victoria Park, London", "lat": "51.536", "lon": "-0.039"}
        return route.fulfill(json=[far, PARK] if value == "Victoria Park" else [far])

    def open_search(self, language="en"):
        self.page.goto(f"http://127.0.0.1/?lang={language}&lat=22.2819&lng=114.1582")
        self.page.locator("#open-search").click()

    def test_landmarks_work_offline_and_bilingually(self):
        self.open_search("tc")
        self.context.set_offline(True)
        self.page.wait_for_function("() => !navigator.onLine")
        for value, title in [("中环", "中環"), ("維園", "維多利亞公園"), ("维多利亚公园", "維多利亞公園"),
                             ("Central", "中環"), ("Hong Kong Station", "香港站")]:
            self.box.fill(value)
            expect(self.local.first).to_contain_text(title)
            expect(self.page.locator("#q-als")).to_have_count(0)
        self.local.first.click()
        expect(self.page.locator("#open-search .val")).to_have_text("香港站")
        self.assertEqual(self.calls, [])

    def test_primary_requires_submit_and_late_results_cannot_replace_new_query(self):
        self.open_search()
        self.box.fill("8 Finance Street")
        self.box.dispatch_event("keydown", {"key": "Enter", "isComposing": True})
        self.page.wait_for_timeout(450)  # Longer than the old autocomplete delay.
        self.assertEqual(self.calls, [])
        self.box.press("Enter")
        expect(self.remote).to_contain_text("International Finance Centre Mall")
        expect(self.fallback).to_have_count(0)
        self.box.fill("Deferred")
        expect(self.remote).to_have_count(0)
        with self.page.expect_request("https://www.als.gov.hk/lookup?*"):
            self.page.locator("#q-als").click()
        expect(self.page.get_by_text("Looking up places…")).to_be_visible()
        self.box.fill("Central")
        with self.page.expect_response("https://www.als.gov.hk/lookup?*"):
            self.pending.pop().fulfill(json=ADDRESS)
        expect(self.local.first).to_contain_text("Central")
        expect(self.remote).to_have_count(0)
        self.local.first.click()
        expect(self.page.locator("#open-search .val")).to_have_text("Central")
        self.assertEqual([c[0] for c in self.calls], [ALS, ALS])

    def test_fallback_is_explicit_bounded_cached_and_rate_limited(self):
        self.open_search()
        for query in ("Victoria Park", "Other Park", "Victoria Park"):
            self.box.fill(query)
            self.page.locator("#q-als").click()
            expect(self.fallback).to_be_visible()
            if len(self.calls) == 1:
                self.assertEqual(self.calls[0][0], ALS)
            self.fallback.click()
            if query == "Other Park":
                expect(self.page.get_by_text("No matches on OpenStreetMap.", exact=False)).to_be_visible()
                expect(self.remote).to_have_count(0)
            else:
                expect(self.remote).to_have_count(1)
                expect(self.remote).to_contain_text("Wan Chai District")
                expect(self.page.get_by_role("link", name="© OpenStreetMap contributors")).to_be_visible()
        self.assertEqual([c[0] for c in self.calls], [ALS, OSM, ALS, OSM])
        first, second = self.calls[1], self.calls[3]
        self.assertGreaterEqual(second[2] - first[2], 1.0)
        self.assertEqual(first[1]["q"], ["Victoria Park"])
        self.assertEqual(first[1]["bounded"], ["1"])
        self.assertEqual(first[1]["viewbox"], ["113.8,22.58,114.45,22.13"])
        self.assertNotIn("countrycodes", first[1])
        self.remote.click()
        expect(self.page.locator("#open-search .val")).to_have_text("Victoria Park")
        point = self.page.evaluate("JSON.parse(localStorage.chk_origin).place.coordinate")
        self.assertAlmostEqual(point["lat"], float(PARK["lat"]))

    def test_no_query_in_diagnostics_on_provider_failure(self):
        self.open_search()
        self.box.fill("OutageTest")
        self.box.press("Enter")
        expect(self.page.get_by_text("HK address lookup unavailable.")).to_be_visible()
        self.fallback.click()
        expect(self.page.get_by_text("OpenStreetMap unavailable.", exact=False)).to_be_visible()
        self.assertEqual([c[0] for c in self.calls], [ALS, OSM])
        self.assertNotIn("OutageTest", self.page.evaluate("JSON.stringify(localStorage)"))


if __name__ == "__main__":
    unittest.main()
