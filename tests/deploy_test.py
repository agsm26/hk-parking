"""Check the publish command against simulated GitHub Pages responses."""
from io import BytesIO
from pathlib import Path
import runpy
import sys
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

ROOT = Path(__file__).resolve().parents[1]
PAGES = "https://agsm26.github.io/hk-parking/"


class DeploymentTest(unittest.TestCase):
    def check(self, missing=None, outdated=None):
        def respond(request, timeout):
            self.assertTrue(request.full_url.startswith(PAGES))
            path = request.full_url.removeprefix(PAGES) or "index.html"
            if path == missing:
                raise HTTPError(request.full_url, 404, "Not Found", None, None)
            data = (ROOT / path).read_bytes()
            return BytesIO(b"X" + data[1:] if path == outdated else data)

        with patch.object(sys, "argv", ["check_deploy.py", "--live-only"]), \
                patch("urllib.request.urlopen", respond), self.assertRaises(SystemExit) as result:
            runpy.run_path(str(ROOT / "check_deploy.py"))
        return result.exception.code

    def test_current_release(self):
        self.assertEqual(self.check(), 0)

    def test_unpublished_site_or_missing_module(self):
        self.assertIn("404", self.check(missing="index.html"))
        self.assertIn("core.js", self.check(missing="core.js"))

    def test_outdated_files_of_the_same_size(self):
        for asset in ("app.js", "sw.js"):
            self.assertIn(asset, self.check(outdated=asset))


if __name__ == "__main__":
    unittest.main()
