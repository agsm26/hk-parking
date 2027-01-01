"""Run with python3 -B tests/browser_planner_test.py. No external navigation."""
import re
import unittest
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect

from browser_parking_test import METER, PARK, START, ParkingBrowserCase


STREET_GUIDE = {
    "carParkId": "12", "entranceStreetEN": "Example Road", "entranceNoteEN": "Turn at the signal",
    "entranceSourceURL": "https://example.com/parking", "entranceCheckedOn": "2026-08-12",
}
MAPPED_PIN = {"lat": 22.3248, "lng": 114.2168, "nameEN": "East ramp"}


class PlannerTest(ParkingBrowserCase):
    def setUp(self):
        super().setUp()
        # Capture the URL passed to the native map handoff, without leaving the app.
        self.page.add_init_script("window.open = url => { window.lastDirections = url; };")
        self.primary = self.page.locator("#panel-find .card.rec")
        self.backup = self.page.locator("#parking-backup")
        self.sheet = self.page.locator("#sheet")
        self.confidence = self.sheet.locator("[data-entrance-confidence]")

    def add_park(self, key, lat, spaces=8):
        self.ids.append(key)
        for rows in self.info.values():
            rows[key].update(latitude=lat, longitude=114.21675)
        self.vacancy[key]["privateCar"][0].update(lastupdate=START, vacancy=spaces)

    def assert_directions(self, action, lat, lng):
        self.page.evaluate("window.lastDirections = null")
        action.click()
        url = urlsplit(self.page.evaluate("window.lastDirections"))
        self.assertEqual(url.hostname, "maps.apple.com")
        query = parse_qs(url.query)
        self.assertEqual(query["dirflg"], ["d"])
        self.assertEqual(tuple(map(float, query["daddr"][0].split(","))), (lat, lng))

    def test_backup_promotes_and_changes_with_filters_and_availability(self):
        self.add_park("27", 22.326)
        self.add_park("30", 22.328)
        self.open_find()
        expect(self.primary).to_have_attribute("data-cp", "12")
        expect(self.backup).to_contain_text("Backup parking")
        card = self.backup.locator(".card")
        expect(card).to_have_attribute("data-cp", "27")
        expect(self.page.locator('#panel-find .card[data-cp="27"]')).to_have_count(1)
        action = self.backup.locator('[data-nav="27"]')
        expect(action).to_have_accessible_name(re.compile("Navigate to backup.*Yau Lai"))
        action.focus()
        self.vacancy["27"]["privateCar"][0]["vacancy"] = 7
        self.page.clock.fast_forward(61_000)
        expect(card.locator(".badge")).to_contain_text("7")
        expect(action).to_be_focused()
        self.assert_directions(action, 22.326, 114.21675)

        self.reading.update(vacancy=0, vacancyEV=0)
        self.page.clock.fast_forward(61_000)
        expect(self.primary).to_have_attribute("data-cp", "27")
        expect(card).to_have_attribute("data-cp", "30")
        expect(self.page.locator("#parking-recommendation")).to_be_focused()
        self.refine_find("distance", '[data-band="b250"]')
        expect(self.primary).to_have_attribute("data-cp", "27")
        expect(self.backup).to_be_hidden()
        self.page.locator(PARK).click()
        self.assert_directions(self.sheet.locator('[data-nav="27"]'), 22.326, 114.21675)

    def test_expired_backup_cannot_start_navigation_between_refreshes(self):
        self.add_park("27", 22.326)
        self.vacancy["27"]["privateCar"][0]["lastupdate"] = "2026-08-31 15:38:16"
        self.open_find()
        action = self.backup.locator('[data-nav="27"]')
        expect(action).to_be_visible()
        # Move the wall clock without running the refresh interval.
        self.page.clock.set_system_time("2026-08-31T16:39:16+08:00")
        action.click()
        self.assertIsNone(self.page.evaluate("window.lastDirections"))
        expect(self.backup).to_be_hidden()
        expect(self.primary).to_have_attribute("data-cp", "12")

    def test_find_now_keeps_the_same_backup_in_the_open_sheet(self):
        self.add_park("27", 22.326)
        self.add_park("30", 22.328)
        self.open_find()
        expect(self.backup.locator(".card")).to_have_attribute("data-cp", "27")
        self.page.locator("#find-now").click()
        expect(self.sheet.locator("h1")).to_have_text("Amoy Plaza")
        options = self.sheet.locator("[data-detail-alternatives]")
        expect(options).to_contain_text("Backup parking")
        expect(options.locator(".card")).to_have_attribute("data-cp", "27")
        expect(self.sheet.locator("[data-close]")).to_be_focused()
        action = options.locator('[data-nav="27"]')
        action.focus()
        self.vacancy["27"]["privateCar"][0]["vacancy"] = 4
        self.page.clock.fast_forward(61_000)
        expect(options.locator(".badge")).to_contain_text("4")
        expect(action).to_be_focused()
        self.vacancy["27"]["privateCar"][0]["vacancy"] = 0
        self.page.clock.fast_forward(61_000)
        expect(options.locator(".card")).to_have_attribute("data-cp", "30")
        expect(self.sheet.locator("[data-close]")).to_be_focused()

    def test_no_backup_when_only_other_choices_are_unusable(self):
        self.add_park("27", 22.326, spaces=0)
        self.add_park("30", 22.327)
        self.vacancy["30"]["privateCar"][0]["lastupdate"] = "2026-08-31 14:00:00"
        self.add_park("31", 22.328)
        for rows in self.info.values():
            rows["31"]["openingHours"] = [
                {"weekdays": ["MON"], "periodStart": "08:00", "periodEnd": "10:00"}
            ]
        self.meter = "V"
        self.meter_info = ("ParkingSpaceId,Street,Latitude,Longitude,VehicleType,LPP,TimeUnit,PaymentUnit\n"
                           "10006A,TEST ROAD,22.325,114.21675,A,60,15,4\n")
        self.open_find()
        self.refine_find("sort", '[data-sort="lowestCost"]')
        expect(self.page.locator(METER)).to_contain_text("max 1 h here")
        expect(self.page.locator('#panel-find .card[data-cp="31"]')).to_contain_text("Closed")
        expect(self.primary).to_have_attribute("data-cp", "12")
        expect(self.backup).to_be_hidden()
        expect(self.page.get_by_text("No confirmed backup matches your filters.")).to_be_visible()
        self.refine_find("sort", '[data-stay="60"]')
        expect(self.backup).to_be_visible()

    def test_verified_entrance_uses_documented_pin_over_nearer_mapped_pin(self):
        self.bundled["/data/curated_carparks.json"] = {"entries": [{
            **STREET_GUIDE, "entranceLatitude": 22.3249, "entranceLongitude": 114.2171,
        }]}
        self.bundled["/data/osm_entrances.json"] = {"entrances": [MAPPED_PIN]}
        self.open_find()
        expect(self.primary).to_contain_text("Verified entrance")
        self.primary.click()
        expect(self.confidence).to_have_attribute("data-entrance-confidence", "verified")
        expect(self.confidence).to_contain_text("Verified entrance")
        expect(self.confidence).to_contain_text("Example Road")
        expect(self.confidence).to_contain_text("Turn at the signal")
        expect(self.confidence).to_contain_text("2026-08-12")
        source = self.confidence.get_by_role("link", name="Entrance source")
        expect(source).to_have_attribute("href", STREET_GUIDE["entranceSourceURL"])
        expect(source).to_be_visible()
        self.assert_directions(self.sheet.locator('[data-nav="12"]'), 22.3249, 114.2171)

    def test_mapped_entrance_identifies_osm_and_sends_the_mapped_pin(self):
        self.bundled["/data/osm_entrances.json"] = {"entrances": [MAPPED_PIN]}
        self.open_find()
        self.primary.click()
        expect(self.confidence).to_have_attribute("data-entrance-confidence", "mapped")
        expect(self.confidence).to_contain_text("Mapped entrance")
        expect(self.confidence).to_contain_text("East ramp")
        expect(self.confidence).to_contain_text("OpenStreetMap")
        self.assert_directions(self.sheet.locator('[data-nav="12"]'), 22.3248, 114.2168)

    def test_street_guidance_does_not_verify_a_nearby_osm_pin(self):
        self.bundled["/data/curated_carparks.json"] = {"entries": [STREET_GUIDE]}
        self.bundled["/data/osm_entrances.json"] = {"entrances": [MAPPED_PIN]}
        self.open_find()
        self.primary.click()
        expect(self.confidence).to_contain_text("Published entrance street")
        expect(self.confidence).to_contain_text("Example Road")
        expect(self.confidence).to_have_attribute("data-entrance-confidence", "mapped")
        self.assert_directions(self.sheet.locator('[data-nav="12"]'), 22.32470074, 114.21675324)

    def test_multiple_mapped_entrances_do_not_route_to_a_guessed_gate(self):
        self.bundled["/data/osm_entrances.json"] = {"entrances": [
            MAPPED_PIN, {"lat": 22.3249, "lng": 114.2169, "nameEN": "West ramp"}
        ]}
        self.open_find()
        self.primary.click()
        expect(self.confidence).to_have_attribute("data-entrance-confidence", "mapped")
        expect(self.confidence).to_contain_text("Several entrances are mapped nearby.")
        expect(self.confidence).not_to_contain_text("East ramp")
        action = self.sheet.locator('[data-nav="12"]')
        expect(action).to_contain_text(re.compile("approximate", re.I))
        self.assert_directions(action, 22.32470074, 114.21675324)

    def test_building_location_is_explicitly_approximate(self):
        self.open_find()
        approx = re.compile("approximate", re.I)
        expect(self.page.locator('#panel-find [data-nav="12"]')).to_contain_text(approx)
        self.primary.click()
        expect(self.confidence).to_have_attribute("data-entrance-confidence", "approximate")
        action = self.sheet.locator('[data-nav="12"]')
        expect(action).to_contain_text(approx)
        self.assert_directions(action, 22.32470074, 114.21675324)

    def test_meter_uses_the_street_section(self):
        self.open_find()
        self.page.locator(METER).click()
        expect(self.confidence).to_have_attribute("data-entrance-confidence", "street")
        action = self.sheet.locator('[data-nav^="meter:"]')
        expect(action).to_contain_text("bays")
        self.assert_directions(action, 22.325, 114.21675)


if __name__ == "__main__":
    unittest.main()
