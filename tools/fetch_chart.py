#!/usr/bin/env python3
"""Fetch NOAA chart images for the mapped area and cut them into 256 px tiles.

    python tools/fetch_chart.py build --zoom 8 14

NOAA's chart server answers a 1024 px request in about 2 s, takes 45 s for a
2048 px one, and sometimes stalls. So this asks for 1024 px blocks (4 x 4 tiles),
gives up on a stalled request quickly, and tries again. Blocks already on disk
are skipped, so rerunning resumes.

Layers 0-7 are the chart itself. 8-12 add data-quality symbols (triangles with
stars) that cover the soundings; they were left out after comparing renders.
"""
import argparse
import collections
import concurrent.futures as cf
import io
import math
import time
from pathlib import Path

import requests
from PIL import Image

AREA = Path(__file__).resolve().parents[1] / "data" / "area.csv"
BBOX = tuple(map(float, AREA.read_text().split()[1].split(",")))      # south, west, north, east
R = 20037508.342789244
BLOCK = 4
WORKERS = 5
URL = ("https://gis.charttools.noaa.gov/arcgis/rest/services/MCS/NOAAChartDisplay/MapServer"
       "/exts/MaritimeChartService/WMSServer?service=WMS&version=1.3.0&request=GetMap"
       "&layers=0,1,2,3,4,5,6,7&styles=&crs=EPSG:3857&format=image/png&transparent=false"
       "&width=1024&height=1024&bbox={},{},{},{}")


def to_tile(lat, lon, z):
    n = 2 ** z
    return (lon + 180) / 360 * n, (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n


def plan(z, water):
    """Blocks covering BBOX. From z12 up, only blocks touching a bathymetry tile."""
    x0, y0 = to_tile(BBOX[2], BBOX[1], z)
    x1, y1 = to_tile(BBOX[0], BBOX[3], z)
    full = {(bx, by) for bx in range(int(x0) // BLOCK, int(x1) // BLOCK + 1)
            for by in range(int(y0) // BLOCK, int(y1) // BLOCK + 1)}
    if z < 12:
        return sorted(full)
    wet = set()
    for w, s, e, n in water:
        a, b = to_tile(n, w, z)
        c, d = to_tile(s, e, z)
        wet |= {(bx, by) for bx in range(int(a) // BLOCK, int(c) // BLOCK + 1)
                for by in range(int(b) // BLOCK, int(d) // BLOCK + 1)}
    return sorted(full & wet)


def fetch(job):
    """Download one block and cut it into tiles. Returns ok, have or FAILED."""
    z, bx, by, out = job
    done = out / str(z) / f"{bx}_{by}.done"
    if done.exists():
        return "have"
    span = 2 * R / 2 ** z * BLOCK
    box = (-R + bx * span, R - (by + 1) * span, -R + (bx + 1) * span, R - by * span)
    for attempt in range(8):
        try:
            r = requests.get(URL.format(*box), timeout=(6, 9 + 3 * attempt))
            if r.status_code != 200 or "image/png" not in r.headers.get("content-type", ""):
                raise ValueError(f"HTTP {r.status_code}")      # WMS errors arrive as XML
            im = Image.open(io.BytesIO(r.content)).convert("RGB")
            if im.size != (1024, 1024):
                raise ValueError("wrong image size")
            pal = im.quantize(64, dither=Image.Dither.NONE)
            done.parent.mkdir(parents=True, exist_ok=True)
            for i in range(BLOCK):
                for j in range(BLOCK):
                    t = pal.crop((i * 256, j * 256, i * 256 + 256, j * 256 + 256))
                    t.save(done.parent / f"{bx*BLOCK+i}_{by*BLOCK+j}.png", optimize=True)
            done.touch()
            return "ok"
        except (requests.RequestException, ValueError, OSError):
            time.sleep(1 + attempt)
    return f"FAILED z{z} {bx},{by}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("build", type=Path)
    ap.add_argument("--zoom", nargs=2, type=int, default=[8, 14])
    a = ap.parse_args()
    water = [tuple(map(float, ln.split()[1:5])) for ln in (a.build / "tiles.txt").read_text().splitlines()]
    water = [w for w in water if w[2] - w[0] < 0.5]       # the few huge tiles are offshore/overview
    jobs = [(z, x, y, a.build / "chart") for z in range(a.zoom[0], a.zoom[1] + 1) for x, y in plan(z, water)]
    print(len(jobs), "blocks", dict(collections.Counter(j[0] for j in jobs)), flush=True)
    t0, c = time.time(), collections.Counter()
    with cf.ThreadPoolExecutor(WORKERS) as ex:
        for i, s in enumerate(ex.map(fetch, jobs), 1):
            c[s.split()[0]] += 1
            if s.startswith("FAILED"):
                print(s, flush=True)
            if i % 100 == 0:
                print(f"{i}/{len(jobs)} {dict(c)} {time.time()-t0:.0f} s", flush=True)
    print("DONE", dict(c), f"{time.time()-t0:.0f} s")
    return 1 if c["FAILED"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
