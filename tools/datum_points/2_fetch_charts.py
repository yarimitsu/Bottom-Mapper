#!/usr/bin/env python3
"""Download the NOAA harbor-scale chart cells (US5) for the area, for their soundings.

    python tools/datum_points/2_fetch_charts.py build
"""
import collections
import concurrent.futures as cf
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from fetch_chart import BBOX  # noqa: E402  (needs the path set above)

CATALOG = "https://charts.noaa.gov/ENCs/ENCProdCat.xml"


def tag(e):
    return e.tag.split("}")[-1].lower()


def cells(root):
    """(name, url) of each US5 cell whose bounding box overlaps the area."""
    south, west, north, east = BBOX
    for cell in root:
        if tag(cell) != "cell":
            continue
        info = {tag(x): (x.text or "").strip() for x in cell}
        points = [{tag(x): float(x.text) for x in v} for v in cell.iter() if tag(v) == "vertex"]
        if not points or not info["name"].startswith("US5"):
            continue
        lon, lat = [p["long"] for p in points], [p["lat"] for p in points]
        if max(lon) > west and min(lon) < east and max(lat) > south and min(lat) < north:
            yield info["name"], info["zipfile_location"]


def fetch(cell, out):
    name, url = cell
    path = out / f"{name}.zip"
    if path.exists():
        return "have"
    try:
        r = requests.get(url, timeout=40)
    except requests.RequestException as e:
        return type(e).__name__
    if r.status_code != 200 or r.content[:2] != b"PK":
        return f"HTTP {r.status_code}"
    path.write_bytes(r.content)
    return "ok"


def main():
    out = Path(sys.argv[1]) / "enc"
    out.mkdir(parents=True, exist_ok=True)
    r = requests.get(CATALOG, timeout=100)
    r.raise_for_status()
    todo = list(cells(ET.fromstring(r.content)))
    with cf.ThreadPoolExecutor(8) as ex:
        result = collections.Counter(ex.map(lambda c: fetch(c, out), todo))
    print(f"{len(todo)} chart cells:", dict(result))
    return 0 if result["ok"] + result["have"] == len(todo) else 1


if __name__ == "__main__":
    sys.exit(main())
