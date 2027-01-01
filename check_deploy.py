#!/usr/bin/env python3
"""Check the Pages app, then compare file sizes on GitHub's main branch.

Usage: python3 check_deploy.py [owner/repo] [--live-only] [--patterns]
Exit code 1 on a missing or outdated deployment or a repository mismatch.
"""
import json, pathlib, sys, urllib.request
repo = next((a for a in sys.argv[1:] if not a.startswith("-")), "agsm26/hk-parking")
here = pathlib.Path(__file__).parent
def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "check_deploy", "Cache-Control": "no-cache"}), timeout=30) as r: return r.read()


def check_pages():
    owner, name = repo.split("/")
    base = f"https://{owner}.github.io/{name}/"
    # Check the entry point people actually open. A matching Git tree can
    # coexist with a disabled Pages site or a previous build on the CDN.
    for path in ("", "sw.js", "mobile.css", "icons.js", "icons/harbour.svg", "app.js", "core.js", "trip.js", "offers.js", "forecast.js", "stations.js", "manifest.json", "data/carparks.json", "data/meter_zones.json"):
        url = base + path
        try:
            live = get(url)
        except OSError as error:
            sys.exit(f"Pages unavailable at {url} ({error})")
        if live != (here / (path or "index.html")).read_bytes():
            sys.exit(f"Live file differs from this release at {url}")
    print(f"Pages entry point, app modules, worker, manifest and parking directories match at {base}")


check_pages()
if "--live-only" in sys.argv:
    sys.exit(0)

tree = json.loads(get(f"https://api.github.com/repos/{repo}/git/trees/main?recursive=1"))["tree"]
remote = {t["path"]: t["size"] for t in tree if t["type"] == "blob"}
local = {}
for p in here.rglob("*"):
    if p.is_file() and not any(part.startswith(".") and part != ".github" for part in p.relative_to(here).parts) and "__pycache__" not in p.parts:
        local[p.relative_to(here).as_posix()] = p.stat().st_size
# data/patterns is written hourly by the patterns workflow, so GitHub is
# expected to be ahead of this folder there. Pass --patterns to compare it too.
if "--patterns" not in sys.argv:
    local = {k: v for k, v in local.items() if not k.startswith("data/patterns/")}
    remote = {k: v for k, v in remote.items() if not k.startswith("data/patterns/")}
missing = sorted(k for k in local if k not in remote)
differ = sorted(k for k in local if k in remote and local[k] != remote[k])
extra = sorted(k for k in remote if k not in local)
print(f"local {len(local)} files, GitHub {len(remote)} files")
for k in missing: print("  MISSING on GitHub:", k)
for k in differ: print(f"  SIZE DIFFERS: {k} local {local[k]} GitHub {remote[k]}")
for k in extra: print("  only on GitHub:", k)
sys.exit(1 if (missing or differ) else 0)
