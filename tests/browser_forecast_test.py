"""Arrival history in the planned comparison and details, using only local fixtures."""
import unittest

from playwright.sync_api import expect

from browser_parking_test import FIND, PARK, START, ParkingBrowserCase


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
        self.progress = self.estimate.locator("[data-arrival-progress]")
        self.requirements = self.page.locator("#trip-comparison [data-arrival-requirements]")
        self.notice = self.page.locator("#trip-comparison > [data-arrival-estimate]")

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
        expect(self.progress).to_have_text("4/4 comparable days")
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
        expect(self.progress).to_have_text("0/4 comparable days")
        expect(self.estimate).to_have_attribute("data-arrival-state", "missing")
        expect(self.estimate).not_to_contain_text("Usually full")
        expect(self.requirements).to_contain_text("18:00–19:00 HKT")
        self.plan(hour=20)  # The index explicitly omits this hour.
        expect(self.requirements).to_contain_text("20:00–21:00 HKT")
        expect(self.progress).to_have_text("0/4 comparable days")

    def test_each_location_has_its_own_count_and_details(self):
        self.ids.append("27")
        for rows in self.info.values():
            rows["27"].update(latitude=22.326, longitude=114.21675)
        self.vacancy["27"]["privateCar"][0].update(lastupdate=START, vacancy=2)
        self.bundled["/data/patterns/index.json"].update(ids=self.ids, count=2)
        # Only 12 reported on Tuesday, only 27 on Wednesday, both on Thursday.
        self.bundled["/data/patterns/0-17.json"]["days"] = [
            {"date": "2026-08-25", "d": "AQ=="}, {"date": "2026-08-26", "d": "BA=="},
            {"date": "2026-08-27", "d": "BQ=="}, {"date": "2026-08-28", "d": "AQ=="},
        ]
        self.open_find()
        self.plan()
        expect(self.requirements).to_contain_text("Weekdays 17:00–18:00 HKT")
        expect(self.requirements).to_contain_text("56 days")
        expect(self.requirements).to_contain_text("excluding today and public holidays")
        expect(self.requirements).to_contain_text("14 days")
        expect(self.progress).to_have_text("3/4 comparable days")
        expect(self.estimate).not_to_contain_text("Usually full")
        other = self.page.locator('#trip-comparison [data-trip-park="27"]')
        expect(other.locator("[data-arrival-progress]")).to_have_text("2/4 comparable days")
        other.locator(".trip-place").click()
        detail = self.page.locator("#sheet [data-detail-trip]")
        expect(detail.locator("[data-arrival-progress]")).to_have_text("2/4 comparable days")
        expect(detail).to_contain_text("Last observed 2026-08-27")
        expect(detail.locator("[data-arrival-requirements]")).to_have_text(self.requirements.inner_text())

    def test_loading_and_failure_do_not_claim_zero_days_and_retry_recovers(self):
        path = "/data/patterns/0-21.json"
        self.bundled["/data/patterns/index.json"]["slices"].append("0-21")
        self.bundled[path] = {**self.bundled["/data/patterns/0-17.json"],
                              "slice": "0-21", "at": "2026-08-28T13:15:00Z"}
        self.open_find()
        pending = []
        self.page.route("**" + path, lambda route: pending.append(route))
        self.addCleanup(lambda: [route.abort() for route in pending])
        self.plan(hour=21)
        expect(self.notice).to_contain_text("Checking arrival history")
        expect(self.progress).to_have_count(0)
        self.assertEqual(len(pending), 1)
        pending.pop().fulfill(status=503)
        self.page.unroute("**" + path)
        expect(self.notice).to_have_attribute("data-arrival-state", "error")
        expect(self.notice).to_contain_text("Could not load arrival history")
        expect(self.progress).to_have_count(0)
        self.page.clock.fast_forward(61_000)
        expect(self.progress).to_have_text("4/4 comparable days")
        expect(self.estimate).to_contain_text("Usually full")

    def test_malformed_records_do_not_claim_zero_days(self):
        self.bundled["/data/patterns/0-17.json"]["days"][-1]["d"] = "Aw=="
        self.open_find()
        self.plan()
        expect(self.notice).to_have_attribute("data-arrival-state", "invalid")
        expect(self.notice).to_contain_text("Could not verify the history")
        expect(self.progress).to_have_count(0)

    def test_stale_history_never_claims_an_estimate(self):
        self.page.clock.set_system_time("2026-09-17T16:37:16+08:00")
        self.open_find()
        self.plan(date="2026-09-17")
        expect(self.estimate).to_have_attribute("data-arrival-state", "stale")
        expect(self.estimate).to_contain_text("History too old. Last observed 2026-08-28.")
        expect(self.estimate).not_to_contain_text("Usually full")
        expect(self.progress).to_have_text("4/4 comparable days")

    def test_traditional_chinese_partial_history(self):
        self.bundled["/data/patterns/0-17.json"]["days"] = [{"date": "2026-08-28", "d": "AQ=="}]
        self.page.goto(FIND.replace("lang=en", "lang=tc"))
        expect(self.car_status).to_contain_text("更新於")
        self.plan()
        expect(self.progress).to_have_text("1/4 個同類日子")
        expect(self.requirements).to_contain_text("平日 17:00–18:00 香港時間")
        expect(self.requirements).to_contain_text("唔計今日同公眾假期")
        expect(self.estimate).to_contain_text("最後紀錄 2026-08-28")
        expect(self.estimate).not_to_contain_text("通常爆滿")

    def test_public_holiday_is_not_an_ordinary_weekday(self):
        self.page.clock.set_system_time("2026-09-30T16:37:16+08:00")
        self.open_find()
        self.plan(date="2026-10-01")
        expect(self.notice).to_contain_text("No estimate for public holidays")
        expect(self.requirements).to_have_count(0)
        expect(self.progress).to_have_count(0)


if __name__ == "__main__":
    unittest.main()
