"""Exercise the dashboard, offline directory and meter timestamps on mobile."""
import json
import unittest
from urllib.parse import urlsplit

from playwright.sync_api import expect

from browser_parking_test import FIND, METER, PARK, ROOT, ParkingBrowserCase


class HealthTest(ParkingBrowserCase):
    def setUp(self):
        super().setUp()
        self.info_down = False
        self.report = {
            "checkedAt": "2026-08-31T08:35:00Z", "trigger": "push", "run": 193,
            "lastScheduledAt": "2026-08-31T02:30:00Z",
            "latestObservation": "2026-08-31T08:35:00Z", "hoursLast24": 6,
            "carParks": 321, "meterZones": 0, "feeds": {"meterZones": {"reason": "stale"}},
        }
        self.bundled["/data/patterns/status.json"] = self.report
        self.health = self.page.locator("#app-health")
        self.refresh = self.page.locator("#health-refresh")

    def respond(self, route):
        url = urlsplit(route.request.url)
        if self.info_down and url.hostname == "api.data.gov.hk" and "data=info" in url.query:
            return route.fulfill(status=503)
        return super().respond(route)

    def test_release_check_is_distinct_from_automatic_run(self):
        self.page.set_viewport_size({"width": 320, "height": 680})
        self.open_find()
        version = self.page.locator("#panel-find .version-link")
        expect(version).to_contain_text("V3.1")
        version.click()
        expect(self.page.locator(".build")).to_contain_text("V3.1")
        expect(self.health).to_contain_text("Release check #193")
        expect(self.health).to_contain_text("10:30")
        expect(self.health).to_contain_text("16:35")
        expect(self.health).to_contain_text("No automatic check")
        expect(self.health).to_contain_text("Meters · data too old")
        expect(self.health).to_contain_text("6 / 24")
        expect(self.health.locator(".coverage i")).to_have_count(6)
        expect(self.page.locator("#chat-fab")).to_be_hidden()
        expect(self.page.locator('#panel-more [data-act="chat"]')).to_be_visible()
        self.assertTrue(self.health.evaluate("el => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth"))
        self.report.update(trigger="schedule", run=194, meterZones=998, feeds={}, hoursLast24=7)
        self.refresh.click()
        expect(self.health).to_contain_text("Automatic #194")
        expect(self.health).to_contain_text("7 / 24")
        expect(self.health.locator(".health-alert")).to_have_count(0)
        self.page.locator("#m-lang").select_option("tc")
        expect(self.health).to_contain_text("預測資料收集")
        expect(self.health).to_contain_text("自動 #194")
        self.page.context.set_offline(True)
        expect(self.health).to_contain_text("離線")
        expect(self.health.locator(".good")).to_have_count(0)
        self.page.locator('#panel-more [data-act="chat"]').click()
        expect(self.page.locator("#chat-in")).to_be_visible()

    def test_unknown_status_old_schema_and_failed_refresh(self):
        self.report["hoursLast24"] = 25
        self.page.goto(FIND + "&tab=more")
        expect(self.health).to_contain_text("Couldn’t refresh")
        expect(self.health.locator(".coverage")).to_have_count(0)
        self.report.clear()
        self.report.update(trigger="schedule", checkedAt="2026-08-31T08:18:00Z",
                           run=191, day="holiday", carParks=100, meterZones=800)
        self.refresh.click()
        expect(self.health).to_contain_text("Holiday check")
        expect(self.health).to_contain_text("Automatic #191")
        expect(self.health.locator(".coverage")).to_have_count(0)
        self.report["checkedAt"] = "invalid"
        self.refresh.click()
        expect(self.health).to_contain_text("Showing the last report")
        expect(self.health).to_contain_text("Automatic #191")

    def test_old_meter_file_is_never_relabelled_as_fresh(self):
        self.meter_headers = {"Last-Modified": "Mon, 31 Aug 2026 06:37:16 GMT"}
        self.page.goto(FIND)
        expect(self.meter_status).to_contain_text("Source 120 min old")
        expect(self.page.locator(METER + " .fresh.stale")).to_be_visible()
        expect(self.car_status).to_contain_text("Updated")

    def test_missing_or_regressed_meter_time_preserves_newer_cache(self):
        self.meter = "V"
        self.open_find()
        expect(self.page.locator(METER + " .lv-limited")).to_be_visible()
        self.meter = "O"
        self.meter_headers = {}
        self.page.clock.fast_forward(121_000)
        expect(self.meter_status).to_contain_text("Update failed")
        expect(self.page.locator(METER + " .lv-limited")).to_be_visible()
        self.meter_headers = {"Last-Modified": "Mon, 31 Aug 2026 08:36:00 GMT"}
        self.page.reload()
        expect(self.meter_status).to_contain_text("Update failed")
        expect(self.page.locator(METER + " .lv-limited")).to_be_visible()

    def test_bundled_directory_then_reconnect(self):
        self.info_down = True
        directory = json.loads((ROOT / "data/carparks.json").read_text())
        park = directory["carparks"][0]
        park.update(id="12", altIds=[], lat=22.3247, lng=114.21675)
        park["name"]["en"] = "Saved directory park"
        directory.update(carparks=[park], at=self.page.evaluate("Date.now()") - 60000)
        self.bundled["/data/carparks.json"] = directory
        self.page.goto(FIND)
        expect(self.page.locator(PARK)).to_contain_text("Saved directory park")
        expect(self.page.locator("#panel-find")).to_contain_text("Using the saved car park directory")
        self.info_down = False
        self.page.clock.fast_forward(61_000)
        expect(self.page.locator(PARK)).to_contain_text("Amoy Plaza")
        expect(self.page.locator("#panel-find")).not_to_contain_text("saved car park directory")


if __name__ == "__main__":
    unittest.main()
