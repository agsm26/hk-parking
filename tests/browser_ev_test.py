"""EV parking cards and open detail sheet with local feed fixtures."""
import unittest

from playwright.sync_api import expect

from browser_parking_test import FIND, PARK, ParkingBrowserCase


class EVTest(ParkingBrowserCase):
    def test_open_sheet_updates_zero_unknown_and_stale_ev_counts(self):
        self.open_find()
        card = self.page.locator(PARK)
        expect(card.locator("[data-ev-tag]")).to_contain_text("2 EV bays vacant")
        card.click()
        ev = self.page.locator("#sheet [data-ev-details]")
        expect(ev.locator("[data-ev-bays]")).to_have_text("5")
        expect(ev.locator("[data-ev-free]")).to_have_text("2")
        expect(ev.locator("[data-ev-charger]")).to_have_text("Listed")
        expect(ev.locator("[data-ev-age]")).to_contain_text("Just updated")
        expect(ev.locator("[data-ev-status]")).to_have_text("Charger operating status unavailable.")

        self.reading.update(vacancyEV=0)
        self.page.clock.fast_forward(61_000)
        expect(ev.locator("[data-ev-free]")).to_have_text("0")
        expect(ev.locator("[data-ev-age]")).to_contain_text("1 min ago")
        expect(card.locator("[data-ev-tag]")).to_contain_text("0 EV bays vacant")
        expect(self.page.locator("#sheet [data-detail-badge]")).to_contain_text("138")

        del self.reading["vacancyEV"]
        self.page.clock.fast_forward(61_000)
        expect(ev.locator("[data-ev-free]")).to_have_text("Unknown")
        expect(ev.locator("[data-ev-age]")).to_have_count(0)
        self.reading.update(vacancyEV=3, lastupdate="2026-08-31 15:00:00")
        self.page.clock.fast_forward(61_000)
        expect(ev.locator("[data-ev-age]")).to_contain_text("Last update 1 h ago")
        expect(ev.locator("[data-ev-free]")).to_have_text("Unknown")
        expect(card.locator("[data-ev-tag]")).to_contain_text("EV vacancy unknown")

    def test_chinese_bays_do_not_imply_listed_charger(self):
        for rows in self.info.values():
            rows["12"]["facilities"] = []
        self.page.goto(FIND.replace("lang=en", "lang=tc"))
        card = self.page.locator(PARK)
        expect(card.locator("[data-ev-tag]")).to_contain_text("電動車空位 2 個")
        card.click()
        ev = self.page.locator("#sheet [data-ev-details]")
        expect(ev.locator("[data-ev-charger]")).to_have_text("未列出")
        expect(ev.locator("[data-ev-status]")).to_have_text("未有充電器運作狀況資料。")

    def test_charge_required_profile_does_not_recommend_unlisted_charger(self):
        for rows in self.info.values():
            rows["12"]["facilities"] = []
        self.open_find()
        self.page.locator('#panel-find [data-chip="evCharging"]').click()
        expect(self.page.locator(PARK + ".rec")).to_be_visible()
        self.page.locator('#tabs [data-tab="vehicle"]').click()
        self.page.locator('[data-act="addVehicle"]').click()
        self.page.locator('[data-sw="needsEVCharging"]').click()
        self.page.locator("#veh-save").click()
        self.page.locator('#tabs [data-tab="find"]').click()
        expect(self.page.locator(PARK)).to_be_visible()
        expect(self.page.locator("#panel-find .rec")).to_have_count(0)


if __name__ == "__main__":
    unittest.main()
