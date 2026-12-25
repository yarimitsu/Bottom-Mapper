#!/usr/bin/env python3
"""Make the coarse offshore map: the shelf from Yakutat to Cape Ommaney.

    python tools/build_offshore.py build

The app draws it underneath the main map, so it shows only where that has no depths.
Source: Zimmermann and Prescott 2015, NOAA Technical Memorandum NMFS-AFSC-287, 100 m
cells, MLLW. Downloads 167 MB to BUILD/extra. Writes data/offshore.js, a small map file
(see pack.js) in base64, as a script so that a page opened by double-click can read it.
"""
import base64
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path

import numpy as np
import requests

import build_depth as bd
from fetch_chart import BBOX, to_tile
from make_pack import DEPTH, write_pack

URL = "https://www.fisheries.noaa.gov/s3/2026-01/CGOA-bathymetry-grid_0.zip"
OUT = Path(__file__).resolve().parents[1] / "data" / "offshore.js"
BOX = 56.0, -140.5, 59.75, -134.2      # south, west, north, east
ZOOM = 10                              # 80 m pixels here, close to the 100 m cells
DEEPEST = 1000                         # meters; beyond the shelf break there is little to show
STEP = 0.2                             # meters; finer steps triple the file for no visible detail


def fetch(folder):
    grid = folder / "grid" / "CGOA_bathymetry_grid" / "cgoa_bathy"
    if grid.exists():
        return grid
    path = folder / "cgoa_grid.zip"
    if not path.exists():
        r = requests.get(URL, timeout=300)
        r.raise_for_status()
        path.write_bytes(r.content)
    with zipfile.ZipFile(path) as z:
        z.extractall(folder / "grid")
    return grid


def main():
    folder = Path(sys.argv[1]) / "extra" / "zimmermann"
    folder.mkdir(parents=True, exist_ok=True)
    grid = fetch(folder)

    x0, y0 = (int(v) // 4 * 4 for v in to_tile(BOX[2], BOX[1], ZOOM))      # align to a zoom 8 tile
    x1, y1 = (int(v) // 4 * 4 + 4 for v in to_tile(BOX[0], BOX[3], ZOOM))
    nx, ny = (x1 - x0) * 256, (y1 - y0) * 256
    size = 2 * bd.R / 2 ** ZOOM
    corners = [-bd.R + x0 * size, -bd.R + x1 * size, bd.R - y1 * size, bd.R - y0 * size]
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "z.bin"
        subprocess.run(["Rscript", str(Path(__file__).with_name("offshore_grid.R")), str(grid), str(out),
                        *map(repr, corners), str(nx), str(ny)], check=True)
        d = np.fromfile(out, "<f4").reshape(ny, nx)
    d[(d < 0) | (d > DEEPEST)] = np.nan                # also removes the -9999 of empty cells
    # Not inside the main map, apart from a narrow overlap: on its shores these cells would
    # spill onto the land
    lon, lat = bd.lonlat(ZOOM, x0 * 256 + np.arange(nx) + 0.5, y0 * 256 + np.arange(ny) + 0.5)
    inside = lambda v, low, high: (v > low + 0.01) & (v < high - 0.01)
    d[np.ix_(inside(lat, BBOX[0], BBOX[2]), inside(lon, BBOX[1], BBOX[3]))] = np.nan
    d = np.round(d / STEP) * STEP
    m = np.isfinite(d).astype(np.uint8)                # class 1, estimated: too coarse to call measured

    recs = []
    for z in (10, 9, 8):
        dp, mp = np.pad(d, 1, constant_values=np.nan), np.pad(m, 1)
        for j in range(d.shape[0] // 256):
            for i in range(d.shape[1] // 256):
                s = np.s_[j * 256:j * 256 + 258, i * 256:i * 256 + 258]
                if mp[s].any():
                    recs.append((DEPTH, z, x0 + i, y0 + j, bd.encode(dp[s], mp[s])))
        d, m = bd.halve(d, m)
        d = np.round(d / STEP) * STEP
        x0, y0 = x0 // 2, y0 // 2
    with tempfile.TemporaryDirectory() as tmp:
        pack = Path(tmp) / "offshore.obpack"
        total = write_pack(pack, recs, {"title": "Offshore", "built": time.strftime("%Y-%m-%d"), "bbox_swne": BOX})
        text = base64.b64encode(pack.read_bytes()).decode()
    OUT.write_text(f"window.OFFSHORE_MAP = '{text}';\n", newline="\n")
    print(f"Wrote {OUT.name}: {len(recs)} tiles, {total / 1e6:.1f} MB, {len(text) / 1e6:.1f} MB as text")


if __name__ == "__main__":
    main()
