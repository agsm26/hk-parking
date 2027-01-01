"""Exercise the installed service worker on a real local /hk-parking/ origin."""
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
import unittest
from urllib.parse import urlsplit

from playwright.sync_api import expect

from browser_parking_test import FIND, PARK, ROOT, ParkingBrowserCase


class AppHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args):
        super().__init__(*args, directory=ROOT)

    def log_message(self, *args):
        pass

    def do_GET(self):
        path = urlsplit(self.path).path
        if not path.startswith("/hk-parking/"):
            return self.send_error(404)
        self.path = path.removeprefix("/hk-parking")
        self.server.paths.append(self.path)
        if self.path in self.server.outage:
            return self.send_error(503)
        super().do_GET()


class LaunchTest(ParkingBrowserCase):
    service_workers = "allow"

    def setUp(self):
        super().setUp()
        self.offline = False
        server = ThreadingHTTPServer(("127.0.0.1", 0), AppHandler)
        server.paths = []
        server.outage = {"/data/curated_carparks.json"}
        self.addCleanup(server.server_close)
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        self.server = server
        self.url = f"http://127.0.0.1:{server.server_port}/hk-parking/?" + FIND.split("?")[1]

    def respond(self, route):
        if self.offline:
            return route.abort("internetdisconnected")
        if urlsplit(route.request.url).hostname == "127.0.0.1":
            return route.continue_()
        return super().respond(route)

    def test_partial_outage_and_offline_relaunch(self):
        self.page.goto(self.url + "&tab=old-shortcut")
        expect(self.car_status).to_contain_text("Updated")
        expect(self.page.locator(PARK)).to_be_visible()
        self.page.wait_for_function("() => !!navigator.serviceWorker.controller", timeout=10000)
        self.assertIn("/data/curated_carparks.json", self.server.paths)
        # Reopening must use the installed release even if the host changes.
        self.server.paths.clear()
        self.page.reload()
        expect(self.page.locator(PARK)).to_be_visible()
        expect(self.car_status).to_contain_text("Updated")
        self.assertNotIn("/core.js", self.server.paths)
        self.offline = True
        self.page.context.set_offline(True)
        self.page.reload()
        expect(self.page.locator(PARK + " .badge b")).to_contain_text("138")
        expect(self.car_status).to_contain_text("Cached")
        expect(self.page.locator("#open-search svg")).to_be_visible()
        expect(self.page.locator(".harbour .destination")).to_have_css("border-radius", "18px")
        self.assertTrue(self.page.evaluate("""async () => {
            const image = new Image();
            image.src = "./icons/harbour.svg";
            await image.decode();
            return image.naturalWidth > 0;
        }"""))

    def test_missing_module_offers_a_way_back(self):
        self.server.outage.add("/core.js")
        self.page.goto(self.url)
        retry = self.page.locator("#launch-retry a")
        expect(retry).to_be_visible(timeout=7000)
        self.server.outage.clear()
        retry.click()
        expect(self.page.locator("#tabs button")).to_have_count(5)


if __name__ == "__main__":
    unittest.main()
