"""Offline parked-session tests. Run with python3 -B tests/browser_session_test.py."""
import base64
import json
import re
import unittest

from playwright.sync_api import expect

from browser_parking_test import FIND, METER, PARK, ROOT, ParkingBrowserCase


PHOTO = ROOT / "vendor/images/marker-icon.png"
REPLACEMENT = ROOT / "vendor/images/marker-icon-2x.png"


class SessionTest(ParkingBrowserCase):
    def start(self, photo=None):
        self.open_find()
        self.page.locator(PARK).click()
        self.page.locator("#sheet [data-park]").click()
        self.page.locator("#dlg-floor").fill("P2")
        self.page.locator("#dlg-bay").fill("B12")
        self.page.locator("#dlg-entrance").fill("Lift <A> & west ramp")
        self.page.locator("#dlg-hrs").select_option("1")
        if photo:
            self.page.locator("#dlg-photo").set_input_files(photo)
        self.page.locator("#dlg-ok").click()
        expect(self.page.locator("#timer")).to_be_visible()

    def stored_photo(self):
        return self.page.evaluate("""() => new Promise((resolve, reject) => {
            const open = indexedDB.open('carparkhk');
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
                const db = open.result;
                const get = db.transaction('kv').objectStore('kv').get('parkingPhoto');
                db.close();
                get.onerror = () => reject(get.error);
                get.onsuccess = () => resolve(get.result?.blob.type ?? null);
            };
        })""")

    def test_hourly_cost_counts_down_and_reminder_survives_reload(self):
        self.start()
        self.page.clock.fast_forward(5 * 60_000)
        expect(self.page.locator("#timer")).to_have_text(re.compile("^00:05:"))
        expect(self.page.locator("#parking-cost")).to_contain_text("$25")
        expect(self.page.locator("#parking-next")).to_contain_text(re.compile(r"\$50 in 00:5[45]:"))
        self.page.reload()
        expect(self.page.locator("[data-parking-location]")).to_contain_text("Lift <A> & west ramp")
        expect(self.page.locator("#parking-cost")).to_contain_text("$25")
        self.page.clock.fast_forward(46 * 60_000)
        expect(self.page.locator("#toast")).to_contain_text("ends soon")
        self.page.clock.fast_forward(10 * 60_000)
        expect(self.page.locator("#timer")).to_have_text(re.compile("^01:01:"))
        expect(self.page.locator("#parking-cost")).to_contain_text("$50")
        expect(self.page.locator("#parking-next")).to_contain_text("$75")

    def test_meter_reprices_on_the_clock_even_when_entry_seconds_differ(self):
        self.meter_info = (
            "ParkingSpaceId,Street,Latitude,Longitude,VehicleType,LPP,OperatingPeriod,TimeUnit,PaymentUnit\n"
            "10006A,TEST ROAD,22.325,114.21675,A,120,T,15,4\n"
        )
        self.meter = "V"
        self.open_find()
        self.page.locator(METER).click()
        self.page.locator("#sheet [data-park]").click()
        self.page.locator("#dlg-ok").click()
        expect(self.page.locator("#parking-cost")).to_have_text("HK$0")
        # Monday fixture starts 16:37:16, code T charges from 17:30:00.
        self.page.clock.fast_forward(52 * 60_000 + 38_000)
        expect(self.page.locator("#parking-cost")).to_have_text("HK$0")
        self.page.clock.fast_forward(10_000)
        expect(self.page.locator("#parking-cost")).to_have_text("HK$4")
        expect(self.page.locator("#parking-next")).to_contain_text("HK$8 in 00:14:")

    def test_local_photo_survives_reload_and_edit_but_stays_out_of_backups(self):
        self.start(PHOTO)
        image = self.page.locator("img#parking-photo")
        expect(image).to_have_js_property("naturalWidth", 25)
        self.assertEqual(self.stored_photo(), "image/jpeg")
        self.assertNotIn("data:image", self.page.evaluate("JSON.stringify(localStorage)"))
        self.page.reload()
        expect(image).to_have_js_property("naturalWidth", 25)
        self.page.locator('[data-act="editSession"]').click()
        expect(self.page.locator("#dlg-floor")).to_have_value("P2")
        expect(self.page.locator("#dlg-bay")).to_have_value("B12")
        self.page.locator("#dlg-bay").fill("B14")
        self.page.locator("#dlg-photo").set_input_files(REPLACEMENT)
        self.page.locator("#dlg-ok").click()
        expect(image).to_have_js_property("naturalWidth", 50)
        self.page.reload()
        expect(image).to_have_js_property("naturalWidth", 50)
        expect(self.page.locator("[data-parking-location]")).to_contain_text("B14")

        self.page.evaluate("""Object.defineProperty(navigator, 'share', {
            value: async ({text}) => { window.backupText = text; }
        })""")
        self.page.locator('#tabs [data-tab="more"]').click()
        self.page.locator('[data-act="backup"]').click()
        code = self.page.evaluate("window.backupText").split("CPHK1.")[1].strip()
        data = json.loads(base64.urlsafe_b64decode(code + "==="))["data"]
        self.assertNotIn("session", data)
        self.assertNotIn("parkingPhoto", data)
        self.assertNotIn("data:image", json.dumps(data))

        self.page.locator('[data-act="clearCache"]').click()
        expect(self.page.locator("#toast")).to_contain_text("Cache cleared")
        self.assertEqual(self.stored_photo(), "image/jpeg")
        self.page.locator('#tabs [data-tab="saved"]').click()
        expect(image).to_have_js_property("naturalWidth", 50)
        self.page.locator('[data-act="removePhoto"]').click()
        self.page.locator("#dlg-ok").click()
        expect(image).to_be_hidden()
        self.assertIsNone(self.stored_photo())
        expect(self.page.locator("[data-parking-location]")).to_contain_text("B14")

    def test_replacing_the_session_without_an_image_removes_the_old_photo(self):
        self.start(PHOTO)
        expect(self.page.locator("#parking-photo")).to_be_visible()
        self.page.locator('#tabs [data-tab="find"]').click()
        self.page.locator(PARK).click()
        self.page.locator("#sheet [data-park]").click()
        expect(self.page.locator("#dlg-title")).to_contain_text("Replace active session")
        self.page.locator("#dlg-bay").fill("A44")
        self.page.locator("#dlg-ok").click()
        expect(self.page.locator("[data-parking-location] dd")).to_have_text(["A44"])
        expect(self.page.locator("#parking-photo")).to_have_count(0)
        self.assertIsNone(self.stored_photo())

    def test_end_session_discards_the_photo(self):
        self.start(PHOTO)
        expect(self.page.locator("#parking-photo")).to_be_visible()
        self.page.locator('[data-act="endSession"]').click()
        self.page.locator("#dlg-ok").click()
        expect(self.page.locator("#timer")).to_be_hidden()
        self.assertIsNone(self.stored_photo())
        self.page.reload()
        expect(self.page.locator("#parking-photo, #timer")).to_have_count(0)
        self.assertNotIn("west ramp", self.page.evaluate("JSON.stringify(localStorage)"))

    def test_stale_end_confirmation_cannot_delete_a_new_session_in_another_tab(self):
        self.start(PHOTO)
        self.page.locator('[data-act="endSession"]').click()
        other = self.page.context.new_page()
        other.on("pageerror", lambda error: self.errors.append(str(error)))
        other.goto(FIND)
        other.locator(PARK).click()
        other.locator("#sheet [data-park]").click()
        other.locator("#dlg-bay").fill("D19")
        other.locator("#dlg-photo").set_input_files(REPLACEMENT)
        other.locator("#dlg-ok").click()
        expect(other.locator("#parking-photo")).to_have_js_property("naturalWidth", 50)
        expect(self.page.locator("[data-parking-location]")).to_contain_text("D19")
        self.page.locator("#dlg-ok").click()
        expect(self.page.locator("#toast")).to_contain_text("changed in another tab")
        self.page.reload()
        expect(self.page.locator("#parking-photo")).to_have_js_property("naturalWidth", 50)
        expect(self.page.locator("[data-parking-location]")).to_contain_text("D19")

    def test_photo_storage_failure_preserves_the_parking_note(self):
        self.page.add_init_script("""const put = IDBObjectStore.prototype.put;
            IDBObjectStore.prototype.put = function (value, key) {
                if (key === 'parkingPhoto') throw new DOMException('Quota full', 'QuotaExceededError');
                return put.apply(this, arguments);
            };""")
        self.start(PHOTO)
        expect(self.page.locator("#toast")).to_contain_text("Could not save parking photo")
        self.page.reload()
        expect(self.page.locator("[data-parking-location]")).to_contain_text("B12")
        self.assertIsNone(self.stored_photo())

    def test_local_storage_full_cannot_orphan_an_indexeddb_photo(self):
        self.page.add_init_script("""const save = Storage.prototype.setItem;
            Storage.prototype.setItem = function (key, value) {
                if (key === 'chk_session' && JSON.parse(value)?.hasPhoto)
                    throw new DOMException('Quota full', 'QuotaExceededError');
                return save.apply(this, arguments);
            };""")
        self.start(PHOTO)
        expect(self.page.locator("#toast")).to_contain_text("Could not save parking photo")
        self.page.reload()
        expect(self.page.locator("[data-parking-location]")).to_contain_text("B12")
        expect(self.page.locator("#parking-photo")).to_have_count(0)
        self.assertIsNone(self.stored_photo())

    def test_invalid_replacement_keeps_the_previous_photo(self):
        self.start(PHOTO)
        self.page.locator('[data-act="editSession"]').click()
        self.page.locator("#dlg-photo").set_input_files({
            "name": "damaged.jpg", "mimeType": "image/jpeg", "buffer": b"broken"
        })
        self.page.locator("#dlg-ok").click()
        expect(self.page.locator("#toast")).to_contain_text("Could not save parking photo")
        self.page.reload()
        expect(self.page.locator("#parking-photo")).to_have_js_property("naturalWidth", 25)

    def test_legacy_session_keeps_floor_without_inventing_a_missing_rate(self):
        for rows in self.info.values():
            rows["12"]["privateCar"] = {"space": 389}
        self.open_find()
        self.page.evaluate("""localStorage.setItem('chk_session', JSON.stringify({
            id: '12', name: {en: 'Amoy Plaza'}, floor: 'P3 · West',
            lat: 22.3247, lng: 114.21675, startedAt: Date.now() - 600000, reminderAt: null
        }))""")
        self.page.goto(FIND + "&tab=saved", wait_until="networkidle")
        expect(self.page.locator("[data-parking-location]")).to_contain_text("P3 · West")
        expect(self.page.locator("#timer")).to_have_text(re.compile("^00:10:"))
        expect(self.page.locator("#parking-cost")).to_have_text("Unavailable")
        expect(self.page.locator("#parking-next")).to_have_text("Next charge unknown")


if __name__ == "__main__":
    unittest.main()
