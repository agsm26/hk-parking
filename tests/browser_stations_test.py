"""Run with python3 -B tests/browser_stations_test.py. No external requests."""
import unittest
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect

from browser_parking_test import FIND, START, ParkingBrowserCase


class StationsTest(ParkingBrowserCase):
    def setUp(self):
        super().setUp()
        self.panel = self.page.locator("#station-panel")
        self.rows = self.panel.locator(".station-option")
        # Place three fixture lots 60 m, 370 m and >1 km from the HK Station symbol.
        self.ids = ["12", "27", "30"]
        for key, lat, spaces in [("12", 22.2852, 5), ("27", 22.288, 18), ("30", 22.298, 85)]:
            for info in self.info.values():
                info[key].update(latitude=lat, longitude=114.15821)
            self.vacancy[key]["privateCar"][0].update(vacancy=spaces, lastupdate=START)

    def test_station_picker_comparison_refresh_and_walk(self):
        self.open_find()
        self.page.locator("#open-stations").click()
        choices = self.page.locator("#q-list [data-pick]")
        expect(choices).to_have_count(7)
        self.page.locator("#q").fill("Unsupported station")
        expect(choices).to_have_count(0)
        expect(self.page.locator("#q-list")).to_contain_text("No match")
        self.page.locator("#q").press("Enter")
        self.page.locator("#q").fill("香港站")
        expect(choices).to_have_count(1)
        expect(self.page.locator("#q-als, #q-osm")).to_have_count(0)
        self.page.locator("#q").press("Enter")
        expect(self.page.locator("#open-search .val")).to_have_text("Hong Kong Station")
        expect(self.panel).to_contain_text("Approximate straight-line")
        expect(self.panel).to_contain_text("Park & Ride discounts excluded")
        source = urlsplit(self.panel.locator(".note a").get_attribute("href"))
        self.assertEqual(source.hostname, "api.data.gov.hk")
        self.assertEqual(parse_qs(source.query)["carparkIds"], ["tdc8p3"])
        expect(self.rows).to_have_count(2)
        self.page.locator('#panel-find [data-sort="mostSpaces"]').click()
        expect(self.rows.first.locator("button")).to_have_attribute("data-cp", "27")
        self.page.locator('#panel-find [data-band="b250"]').click()
        expect(self.rows).to_have_count(1)
        expect(self.rows).to_contain_text("60 m")
        expect(self.rows).to_contain_text("5 spaces")
        walk = urlsplit(self.rows.locator("a").get_attribute("href"))
        self.assertEqual(walk.hostname, "maps.apple.com")
        self.assertEqual(parse_qs(walk.query), {"saddr": ["22.2852,114.15821"],
                                                "daddr": ["22.28467,114.15821"], "dirflg": ["w"]})
        self.rows.locator("button").click()
        expect(self.page.locator("#sheet h1")).to_have_text("Amoy Plaza")
        self.page.locator("#sheet [data-close]").click()
        self.reading.update(vacancy=0, vacancyEV=0)
        self.page.clock.fast_forward(61_000)
        expect(self.rows).to_have_count(0)
        expect(self.panel).to_contain_text("No matching car parks")

    def test_planned_station_pricing_stays_within_the_transfer_area(self):
        self.open_find()
        self.page.locator("#open-stations").click()
        self.page.locator("#q").fill("HK Station")
        self.page.locator("#q").press("Enter")
        self.page.locator('[data-act="editTrip"]').click()
        self.page.locator("#dlg-arrival").fill("2026-08-31T18:00")
        self.page.locator("#dlg-departure").fill("2026-08-31T20:00")
        self.page.locator("#dlg-ok").click()
        plan = self.page.locator("#trip-comparison")
        expect(plan).to_contain_text("Car parks within 1 km of the station.")
        expect(plan.locator("[data-trip-park]")).to_have_count(2)
        self.assertEqual(
            set(plan.locator("[data-trip-park]").evaluate_all("rows => rows.map(row => row.dataset.tripPark)")),
            {"12", "27"},
        )

    def test_offline_bilingual_search_history_and_offer_limitations(self):
        self.page.set_viewport_size({"width": 320, "height": 740})
        self.page.goto(FIND.replace("lang=en", "lang=tc"))
        self.page.context.set_offline(True)
        self.page.wait_for_function("() => !navigator.onLine")
        self.page.locator("#open-search").click()
        self.page.locator("#q").fill("MTR Olympic")
        self.page.locator('#q-list [data-pick^="landmark:"]').click()
        expect(self.page.locator("#open-search .val")).to_have_text("奧運站")
        expect(self.panel).to_contain_text("2026-09-10")
        expect(self.panel).to_contain_text("請確認最新條款及適用停車場")
        self.assertTrue(self.page.evaluate("document.documentElement.scrollWidth <= innerWidth"))
        self.page.locator("#open-stations").click()
        self.page.locator("#q").fill("Tsing Yi")
        self.page.locator("#q").press("Enter")
        expect(self.page.locator("#open-search .val")).to_have_text("青衣站")
        self.page.locator("#open-search").click()
        self.page.locator('#q-list [data-pick="search:station:olympic"]').click()
        expect(self.panel).to_contain_text("奧海城")
        self.page.locator("#open-search").click()
        self.page.locator("#q").fill("Central")
        self.page.locator('#q-list [data-pick^="landmark:"]').first.click()
        expect(self.panel).to_have_count(0)

    def test_station_named_garage_is_not_an_automatic_recommendation(self):
        station_id = "tdc8p3"
        self.ids = [station_id]
        for info in self.info.values():
            info[station_id] = dict(info["12"], park_Id=station_id, name="MTR Hong Kong Station Car Park")
        self.vacancy[station_id] = dict(self.vacancy["12"], park_Id=station_id)
        self.reading.update(vacancy=0, vacancyEV=0)
        self.open_find()
        self.page.locator("#open-stations").click()
        self.page.locator("#q").fill("HK Station")
        self.page.locator("#q").press("Enter")
        expect(self.panel).to_contain_text("MTR Hong Kong Station Car Park · Full")
        expect(self.rows).to_have_count(0)
        self.reading.update(vacancy=1)
        self.page.clock.fast_forward(61_000)
        expect(self.rows).to_have_count(1)
        expect(self.rows).to_contain_text("1 space")
        expect(self.panel).not_to_contain_text("Full")


if __name__ == "__main__":
    unittest.main()
