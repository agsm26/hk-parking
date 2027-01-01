"""Mobile layout and staged Find/Map refinements, using local fixtures only."""
import unittest

from playwright.sync_api import expect

from browser_parking_test import FIND, METER, PARK, ParkingBrowserCase


class MobileDesignTest(ParkingBrowserCase):
    def setUp(self):
        super().setUp()
        self.dialog = self.page.locator("dialog#refine")
        self.meters = self.dialog.locator('[data-chip="streetMeters"]')
        self.distance = self.dialog.locator('[data-band="b250"]')
        self.cheapest = self.dialog.locator('[data-sort="lowestCost"]')
        self.hour = self.dialog.locator('[data-stay="60"]')

    def test_cancel_and_keyboard_escape_discard_edits(self):
        self.open_find()
        trigger = self.page.locator('#panel-find [data-refine="filters"]')
        trigger.click()
        self.meters.click()
        expect(self.meters).to_have_attribute("aria-pressed", "false")
        # A preview must leave actual results untouched until Apply.
        expect(self.page.locator(METER)).to_have_count(1)
        self.page.locator("#refine-cancel").click()
        expect(self.dialog).to_be_hidden()
        trigger.press("Enter")
        expect(self.meters).to_have_attribute("aria-pressed", "true")
        self.distance.press("Space")
        expect(self.distance).to_have_attribute("aria-checked", "true")
        self.page.keyboard.press("Escape")
        expect(self.dialog).to_be_hidden()
        expect(trigger).to_be_focused()
        trigger.press("Space")
        expect(self.distance).to_have_attribute("aria-checked", "false")
        self.page.locator("#refine-cancel").click()
        expect(self.page.locator(METER)).to_be_visible()

    def test_apply_survives_refresh_reopen_and_reload(self):
        self.open_find()
        self.page.locator('#panel-find [data-refine="sort"]').click()
        self.cheapest.click()
        self.hour.click()
        self.meters.click()
        self.distance.click()
        # The Find panel can be rebuilt by the vacancy timer while editing.
        self.reading.update(vacancy=42)
        self.page.clock.fast_forward(61_000)
        expect(self.page.locator(PARK + " .badge b")).to_contain_text("42")
        expect(self.dialog).to_be_visible()
        expect(self.hour).to_have_attribute("aria-checked", "true")
        self.page.locator("#refine-apply").click()
        expect(self.page.locator(METER)).to_have_count(0)
        self.page.reload()
        expect(self.page.locator(PARK)).to_be_visible()
        self.page.locator('#panel-find [data-refine="distance"]').click()
        expect(self.cheapest).to_have_attribute("aria-checked", "true")
        expect(self.hour).to_have_attribute("aria-checked", "true")
        expect(self.distance).to_have_attribute("aria-checked", "true")
        expect(self.meters).to_have_attribute("aria-pressed", "false")
        self.page.locator("#refine-clear").click()
        expect(self.dialog.locator('[data-sort="bestMatch"]')).to_have_attribute("aria-checked", "true")
        expect(self.dialog.locator('[data-band="all"]')).to_have_attribute("aria-checked", "true")
        expect(self.meters).to_have_attribute("aria-pressed", "true")
        self.page.locator("#refine-apply").click()
        expect(self.page.locator(METER)).to_be_visible()

    def test_map_and_find_share_only_applied_settings(self):
        self.open_find()
        self.refine_find("distance", '[data-band="b250"]', '[data-chip="streetMeters"]')
        expect(self.page.locator(METER)).to_have_count(0)
        self.page.locator('#tabs [data-tab="map"]').click()
        expect(self.page.locator("#map .pin").first).to_be_visible()
        self.page.locator('#map-top [data-refine="filters"]').click()
        expect(self.distance).to_have_attribute("aria-checked", "true")
        expect(self.meters).to_have_attribute("aria-pressed", "false")
        self.meters.click()
        self.dialog.locator('[data-sort="nearest"]').click()
        self.page.locator("#refine-apply").click()
        expect(self.dialog).to_be_hidden()
        self.page.locator('#tabs [data-tab="find"]').click()
        expect(self.page.locator(METER)).to_be_visible()
        self.page.locator('#panel-find [data-refine="sort"]').click()
        expect(self.dialog.locator('[data-sort="nearest"]')).to_have_attribute("aria-checked", "true")
        expect(self.distance).to_have_attribute("aria-checked", "true")

    def test_feed_summary_reveals_both_update_times(self):
        self.open_find()
        summary = self.page.locator("#feed-summary")
        expect(summary).to_have_attribute("aria-expanded", "false")
        expect(self.car_status).to_be_hidden()
        summary.click()
        expect(summary).to_have_attribute("aria-expanded", "true")
        expect(self.car_status).to_be_visible()
        expect(self.page.locator('#feed-times [data-feed-status="meters"]')).to_be_visible()
        summary.click()
        expect(self.car_status).to_be_hidden()

    def test_top_pick_directions_clear_the_tabs_with_browser_controls(self):
        # A 390px iPhone with browser toolbars leaves 664px for the page.
        self.page.set_viewport_size({"width": 390, "height": 664})
        self.reading.pop("vacancyEV", None)
        self.open_find()
        card = self.page.locator(PARK)
        expect(card.locator("[data-ev-tag]")).to_contain_text("EV vacancy unknown")
        directions = self.page.locator('[data-planner-action="primary"]').bounding_box()
        dock = self.page.locator("#tabs").bounding_box()
        self.assertLess(directions["y"] + directions["height"], dock["y"])

    def test_saved_name_and_actions_fit_on_small_phones(self):
        self.page.set_viewport_size({"width": 320, "height": 568})
        self.open_find()
        self.page.locator(PARK).click()
        self.page.locator('#sheet [data-fav="12"]').click()
        self.page.locator("#sheet [data-close]").first.click()
        self.page.locator('#tabs [data-tab="saved"]').click()
        row = self.page.locator("#panel-saved .list-item").filter(has=self.page.locator("[data-pin]"))
        name = row.locator(".txt")
        expect(name).to_contain_text("Amoy Plaza")
        self.assertGreater(name.bounding_box()["width"], 140)
        self.assertTrue(row.evaluate("el => el.scrollWidth <= el.clientWidth"))
        row.locator("[data-pin]").click()
        expect(row.locator("[data-pin]")).to_have_attribute("aria-pressed", "true")

    def test_compact_phone_layout_in_both_languages(self):
        self.page.set_viewport_size({"width": 320, "height": 568})
        for lang, scheme in [("tc", "dark"), ("en", "light")]:
            with self.subTest(lang=lang, scheme=scheme):
                self.page.emulate_media(color_scheme=scheme)
                self.page.goto(FIND.replace("lang=en", "lang=" + lang))
                expect(self.page.locator(PARK + " .badge b")).to_contain_text("138")
                expect(self.page.locator("#tabs button")).to_have_count(5)
                self.assertTrue(self.page.evaluate("document.documentElement.scrollWidth <= innerWidth"))
                for selector in ["#tabs", "#panel-find", "#panel-find .card.rec"]:
                    self.assertTrue(self.page.locator(selector).evaluate(
                        "el => el.scrollWidth <= el.clientWidth + 1"), selector)
                self.page.locator('#panel-find [data-refine="sort"]').click()
                self.cheapest.click()
                expect(self.hour).to_be_visible()
                self.assertTrue(self.dialog.evaluate("el => el.scrollWidth <= el.clientWidth + 1"))
                self.hour.click()
                self.page.locator("#refine-apply").click()
                expect(self.dialog).to_be_hidden()


if __name__ == "__main__":
    unittest.main()
