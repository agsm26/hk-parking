"""Exercise planned public-holiday pricing and date validation in Chromium."""
import unittest

from playwright.sync_api import expect

from browser_parking_test import ParkingBrowserCase


class TripTest(ParkingBrowserCase):
    def test_future_price_is_separate_from_live_availability_and_survives_reload(self):
        for info in self.info.values():
            info["12"]["privateCar"]["hourlyCharges"] = [
                {"type": "half-hour", "price": 15, "periodStart": "08:00", "periodEnd": "20:00"},
                {"type": "half-hour", "price": 6, "periodStart": "20:00", "periodEnd": "08:00"},
                {"type": "half-hour", "price": 19, "weekdays": ["PH"]},
            ]
            info["12"]["privateCar"]["dayNightParks"] = []
        self.bundled["/data/holidays.json"] = {"dates": ["2026-09-01"]}
        self.reading.update(vacancy=0, vacancyEV=0)
        self.open_find()
        self.page.locator('[data-act="editTrip"]').click()
        self.page.locator("#dlg-arrival").fill("2026-09-01T19:30")
        self.page.locator("#dlg-departure").fill("2026-09-01T19:00")
        self.page.locator("#dlg-ok").click()
        expect(self.page.locator("#dlg")).to_contain_text("Departure must be after arrival.")
        expect(self.page.locator("#dlg-arrival")).to_have_value("2026-09-01T19:30")
        self.page.locator("#dlg-departure").fill("2026-09-01T20:35")
        self.page.locator("#dlg-ok").click()
        compare = self.page.locator('#trip-comparison [data-trip-park="12"]')
        expect(compare.locator("[data-trip-price]")).to_have_text("HK$57")
        expect(self.page.locator("#panel-find .card.rec")).to_have_count(0)
        compare.locator(".trip-place").click()
        expect(self.page.locator("#sheet [data-detail-trip]")).to_contain_text("HK$57")
        self.page.locator("#sheet [data-close]").click()
        self.page.reload()
        expect(compare.locator("[data-trip-price]")).to_have_text("HK$57")
        self.page.locator('[data-act="clearTrip"]').click()
        expect(self.page.locator("#trip-comparison")).to_have_count(0)

    def test_sunday_prohibited_meter_is_excluded_from_sunday_plan(self):
        self.meter_info = (
            "ParkingSpaceId,Street,Latitude,Longitude,VehicleType,LPP,OperatingPeriod,TimeUnit,PaymentUnit\n"
            "10006A,TEST ROAD,22.325,114.21675,A,120,P,15,4\n"
        )
        self.meter = "V"
        self.open_find()
        self.page.locator('[data-act="editTrip"]').click()
        self.page.locator("#dlg-arrival").fill("2026-09-06T10:00")
        self.page.locator("#dlg-departure").fill("2026-09-06T11:00")
        self.page.locator("#dlg-ok").click()
        comparison = self.page.locator("#trip-comparison")
        expect(comparison.locator('[data-trip-park="12"]')).to_be_visible()
        expect(comparison.locator('[data-trip-park^="meter:"]')).to_have_count(0)
        expect(self.page.locator('#panel-find .card[data-cp^="meter:"]')).to_be_visible()


if __name__ == "__main__":
    unittest.main()
