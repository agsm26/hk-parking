"""Arrival history in the planned comparison and details, using only local fixtures."""
import unittest

from playwright.sync_api import expect

from browser_parking_test import PARK, ParkingBrowserCase


class ForecastTest(ParkingBrowserCase):
    def setUp(self):
        super().setUp()
        self.bundled["/data/holidays.json"] = {"dates": ["2026-10-01"]}
        self.bundled["/data/patterns/index.json"] = {
            "version": 1, "ids": ["12"], "count": 1, "slices": ["0-17", "0-18"]
        }
        # Full on the four past weekdays at 17:00. Intentionally contradict
        # the live Amoy Plaza feed (138 spaces) and omit dates from 18:00.
        self.bundled["/data/patterns/0-17.json"] = {
            "version": 2, "slice": "0-17", "at": "2026-08-28T09:15:00Z", "places": 1, "d": "AGQE",
            "days": [{"date": f"2026-08-{day}", "d": "AQ=="} for day in range(25, 29)]
        }
        self.bundled["/data/patterns/0-18.json"] = {
            "version": 1, "slice": "0-18", "at": "2026-08-28T10:15:00Z", "places": 1, "d": "AGQY"
        }
        self.option = self.page.locator('#trip-comparison [data-trip-park="12"]')
        self.estimate = self.option.locator("[data-arrival-estimate]")

    def plan(self, date="2026-08-31", hour=17):
        self.page.locator('#panel-find [data-act="editTrip"]').click()
        self.page.locator("#dlg-arrival").fill(f"{date}T{hour}:00")
        self.page.locator("#dlg-departure").fill(f"{date}T{hour + 1}:00")
        self.page.locator("#dlg-ok").click()

    def test_an_empty_history_day_finishes_loading(self):
        self.open_find()
        self.page.locator(PARK).click()
        self.page.locator('[data-chartday="1"]').click()
        expect(self.page.locator("#daychart")).to_contain_text("Not enough readings yet")

    def test_history_does_not_replace_live_vacancies(self):
        self.open_find()
        self.plan()
        expect(self.estimate).to_contain_text("Historical estimate")
        expect(self.estimate).to_contain_text("Usually full")
        expect(self.estimate).to_contain_text("0 of 4")
        expect(self.estimate).to_contain_text("Low confidence")
        expect(self.estimate).to_contain_text("2026-08-28")
        expect(self.page.locator(PARK + " .badge")).to_contain_text("138")
        self.option.locator('[data-cp="12"]').click()
        expect(self.page.locator("#sheet [data-detail-trip] [data-arrival-estimate]")).to_have_text(
            self.estimate.inner_text()
        )
        expect(self.page.locator("#sheet [data-detail-badge]")).to_contain_text("138")

    def test_switching_to_an_undated_hour_removes_the_previous_estimate(self):
        self.open_find()
        self.plan()
        expect(self.estimate).to_contain_text("0 of 4")
        self.plan(hour=18)
        notice = self.page.locator("#trip-comparison > [data-arrival-estimate]")
        expect(notice).to_contain_text("Not enough comparable days")
        expect(self.estimate).to_have_count(0)

    def test_public_holiday_is_not_an_ordinary_weekday(self):
        self.page.clock.set_system_time("2026-09-30T16:37:16+08:00")
        self.open_find()
        self.plan(date="2026-10-01")
        expect(self.page.locator("#trip-comparison > [data-arrival-estimate]")).to_contain_text("No estimate for public holidays")


if __name__ == "__main__":
    unittest.main()
