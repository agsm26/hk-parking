"""Mall offer terms inside the planned comparison and selected car park."""
import json
import unittest

from playwright.sync_api import expect

from browser_parking_test import ROOT, ParkingBrowserCase


class OfferTest(ParkingBrowserCase):
    def setUp(self):
        super().setUp()
        data = json.loads((ROOT / "data" / "curated_carparks.json").read_text(encoding="utf-8"))
        moko = next(entry for entry in data["entries"] if "tdc368p1" in entry.get("carParkIds", []))
        # Pair the shipped MOKO terms with a deterministic tariff fixture.
        self.bundled["/data/curated_carparks.json"] = {"entries": [{**moko, "carParkIds": ["12"]}]}
        self.bundled["/data/holidays.json"] = {"dates": ["2026-09-18"]}
        self.option = self.page.locator('#trip-comparison [data-trip-park="12"]')
        self.offers = self.option.locator("[data-trip-offers]")

    def plan(self, arrival, departure):
        self.page.locator('#panel-find [data-act="editTrip"]').click()
        self.page.locator("#dlg-arrival").fill(arrival)
        self.page.locator("#dlg-departure").fill(departure)
        self.page.locator("#dlg-ok").click()
        expect(self.option.locator("[data-trip-price]")).to_have_text("HK$50")

    def test_conditions_change_with_arrival_day_and_the_standard_quote_stays_visible(self):
        self.page.clock.set_system_time("2026-09-11T10:00:00+08:00")
        self.open_find()
        self.plan("2026-09-11T18:00", "2026-09-11T19:30")
        self.offers.get_by_text("Conditional mall offers").click()
        expect(self.offers).to_contain_text("The Point weekday offer")
        expect(self.offers).to_contain_text("HK$200")
        expect(self.offers).to_contain_text("180 min free")
        expect(self.offers).not_to_contain_text("HK$400")
        expect(self.offers).to_contain_text("Expiry unspecified")
        expect(self.offers.get_by_role("link", name="Operator terms")).to_have_attribute(
            "href", "https://www.moko.com.hk/about-moko/parking/"
        )

        self.option.get_by_role("button", name="Amoy Plaza").click()
        detail = self.page.locator("#sheet [data-detail-trip]")
        expect(detail).to_contain_text("HK$50")
        detail.get_by_text("Conditional mall offers").click()
        expect(detail.locator("[data-trip-offers]")).to_contain_text("The Point weekday offer")
        self.page.locator("#sheet [data-close]").click()

        self.plan("2026-09-12T18:00", "2026-09-12T19:30")
        if not self.offers.evaluate("entry => entry.open"):
            self.offers.get_by_text("Conditional mall offers").click()
        expect(self.offers).to_contain_text("The Point weekend and holiday offer")
        expect(self.offers).to_contain_text("HK$400")
        expect(self.offers).not_to_contain_text("HK$200")
        expect(self.option.locator("[data-trip-price]")).to_have_text("HK$50")

    def test_older_terms_require_rechecking_and_keep_the_base_price(self):
        self.page.clock.set_system_time("2026-12-18T10:00:00+08:00")
        self.open_find()
        self.plan("2026-12-18T18:00", "2026-12-18T19:30")
        self.offers.get_by_text("Conditional mall offers").click()
        expect(self.offers).to_contain_text("Check current terms before relying on this offer.")
        expect(self.offers).to_contain_text("Checked 2026-09-10")
        expect(self.option.locator("[data-trip-price]")).to_have_text("HK$50")


if __name__ == "__main__":
    unittest.main()
