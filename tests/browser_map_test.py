"""Exercise Leaflet's real tile events with local images and no remote calls."""
import unittest
from urllib.parse import urlsplit

from playwright.sync_api import expect

from browser_parking_test import PARK, ROOT, ParkingBrowserCase


class MapFallbackTest(ParkingBrowserCase):
    def setUp(self):
        super().setUp()
        self.failure = None
        self.government, self.osm = [], []
        self.open_find()

    def respond(self, route):
        url = urlsplit(route.request.url)
        if url.hostname == "mapapi.geodata.gov.hk" and "/basemap/" in url.path:
            self.government.append(url.path)
            if self.failure == "stall":
                self.addCleanup(route.abort)
                return
            if self.failure == "all" or (self.failure == "one" and len(self.government) == 1):
                return route.fulfill(status=503)
        if url.hostname == "tile.openstreetmap.org":
            self.osm.append(url.path)
            return route.fulfill(path=ROOT / "vendor/images/marker-icon.png")
        return super().respond(route)

    def expect_fallback(self, selector):
        panel = self.page.locator(selector)
        expect(panel.locator('img.leaflet-tile-loaded[src*="tile.openstreetmap.org"]').first).to_be_visible()
        expect(panel.locator(".leaflet-control-attribution")).to_contain_text("OpenStreetMap")
        expect(panel.locator('img[src*="mapapi.geodata.gov.hk"]')).to_have_count(0)
        self.assertTrue(self.osm)
        self.assertEqual(len(self.osm), len(set(self.osm)))

    def test_stalled_base_falls_back_even_if_labels_load(self):
        self.failure = "stall"
        self.page.locator('#tabs [data-tab="map"]').click()
        expect(self.page.locator('#map img.leaflet-tile-loaded[src*="/label/"]').first).to_be_visible()
        self.assertTrue(self.government)
        self.assertFalse(self.osm)
        self.page.clock.fast_forward(6500)
        self.expect_fallback("#map")
        expect(self.page.locator("#map .pin, #map .cluster").first).to_be_visible()
        self.assertTrue(all("/wgs84/16/" in path for path in self.government))

    def test_small_detail_map_recovers_from_complete_failure(self):
        self.failure = "all"
        self.page.locator(PARK).click()
        self.expect_fallback("#minimap")
        self.assertGreater(len(self.government), 0)
        self.assertLess(len(self.government), 8)
        expect(self.page.locator("#minimap .leaflet-overlay-pane path").first).to_be_attached()

    def test_hidden_map_waits_until_visible_to_fetch_fallback(self):
        self.failure = "stall"
        self.page.locator('#tabs [data-tab="map"]').click()
        expect(self.page.locator('#map img.leaflet-tile-loaded[src*="/label/"]').first).to_be_visible()
        self.page.locator('#tabs [data-tab="find"]').click()
        self.page.clock.fast_forward(6500)
        self.assertFalse(self.osm)
        self.page.locator('#tabs [data-tab="map"]').click()
        self.expect_fallback("#map")

    def test_one_broken_tile_does_not_change_provider(self):
        self.failure = "one"
        self.page.locator('#tabs [data-tab="map"]').click()
        self.page.wait_for_function("""() => {
            const tiles = [...document.querySelectorAll('#map img[src*="/basemap/"]')];
            return tiles.length > 2 && tiles.every(tile => tile.complete);
        }""")
        self.page.clock.fast_forward(6500)
        expect(self.page.locator("#map .leaflet-control-attribution")).to_contain_text("Lands Department")
        self.assertFalse(self.osm)

    def test_closed_detail_map_cancels_timeout(self):
        self.failure = "stall"
        self.page.locator(PARK).click()
        expect(self.page.locator('#minimap img.leaflet-tile-loaded[src*="/label/"]').first).to_be_visible()
        self.page.locator("#sheet [data-close]").first.click()
        expect(self.page.locator("#sheet")).to_be_hidden()
        self.page.clock.fast_forward(6500)
        self.failure = None
        self.page.locator('#tabs [data-tab="map"]').click()
        expect(self.page.locator('#map img.leaflet-tile-loaded[src*="/basemap/"]').first).to_be_visible()
        self.assertFalse(self.osm)


if __name__ == "__main__":
    unittest.main()
