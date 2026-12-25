#!/usr/bin/env python3
"""Collect the soundings NOAA digitized from its survey sheets, for the soundings layer.

    python tools/build_soundings.py build PACK.obpack

PACK is a map built from BlueTopo alone (see extra_sonar/check_ship.py); it says where
sonar covers the whole bottom. Downloads about 22 MB to BUILD/soundings.
Writes data/soundings.js. It is a script, not a data file, so that index.html opened by
double-click can read it too. Base64 of, little-endian:
    uint32   tile count, then for each zoom 15 tile that has soundings:
    uint16   x, y, then five totals: how many of its soundings show at zoom 14, 15 ... 18
    4 bytes  per sounding: pixel x, pixel y (uint8), depth in 0.1 m below MLLW (uint16)
"""
import base64
import concurrent.futures as cf
import gzip
import struct
import sys
from pathlib import Path

import numpy as np
import requests
from scipy.ndimage import uniform_filter
from scipy.spatial import cKDTree

from check_pack import Pack
from fetch_chart import BBOX
from make_pack import decode

INDEX = ("https://gis.ngdc.noaa.gov/arcgis/rest/services/web_mercator/nos_hydro_dynamic/MapServer/1/query")
FILES = "https://data.ngdc.noaa.gov/platforms/ocean/nos/coast"
OUT = Path(__file__).resolve().parents[1] / "data" / "soundings.js"

# Positions were checked against modern sonar, NOAA's electronic charts and neighboring
# surveys. Those from 1901-26 are 180 to 300 m out of place, except one. Later ones agree
# within about 25 m, except those in EXCLUDE.
FIRST_YEAR = 1930
OLDER = {"H04640"}
TAKU = "Taku Inlet has silted up since, so neither its depth nor its position can be checked"
EXCLUDE = {
    "H06267": TAKU, "H06275": TAKU, "H08032": TAKU, "H08033": TAKU, "H08545": TAKU, "H08546": TAKU,
    "H06578": "36 m out of place",
    "H06856": "310 m out of place",
    "H06945": "46 m out of place",
    "H08816": "part of the file is in the wrong unit",
    "H09141": "32 m out of place",
    "H09316": "40 m out of place",
    "F00339": "108 m out of place",
}
SUPERSEDED = 60      # meters; an older sounding this close to one from a newer survey is dropped
LABEL = (40, 22)      # screen pixels kept clear for a number, so the bottom shows between them
ZOOMS = range(14, 19)


def surveys():
    """{survey: (year, folder)} for surveys with digitized soundings in the app's box."""
    s, w, n, e = BBOX
    r = requests.get(INDEX, timeout=120, params=dict(
        where="1=1", geometry=f"{w},{s},{e},{n}", geometryType="esriGeometryEnvelope", inSR=4326,
        spatialRel="esriSpatialRelIntersects", outFields="SURVEY_ID,SURVEY_YEAR,DOWNLOAD_URL",
        returnGeometry="false", f="json"))
    r.raise_for_status()
    d = r.json()
    if d.get("exceededTransferLimit") or not d.get("features"):
        raise SystemExit("The survey list is incomplete.")
    rows = [f["attributes"] for f in d["features"]]
    return {a["SURVEY_ID"]: (a["SURVEY_YEAR"], a["DOWNLOAD_URL"].split("/")[-2]) for a in rows}


def fetch(folder, survey, folder_out):
    """Survey file from disk or NOAA; None if NOAA has no digitized soundings for it."""
    path = folder_out / f"{survey}.xyz.gz"
    if not path.exists():
        r = requests.get(f"{FILES}/{folder}/{survey}/GEODAS/{survey}.xyz.gz", timeout=60)
        if r.status_code == 404:
            return None
        r.raise_for_status()
        path.write_bytes(r.content)
    return path


def read(path):
    """lon, lat, depth of the usable soundings in one survey."""
    with gzip.open(path, "rt") as f:
        names = f.readline().strip().split(",")
        if names != ["survey_id", "lat", "long", "depth", "quality_code", "active"]:
            raise ValueError(f"{path.name}: unexpected columns {names}")
        a = np.genfromtxt(f, delimiter=",", usecols=(1, 2, 3, 5), ndmin=2)
    lat, lon, d, active = a.T
    s, w, n, e = BBOX
    # NOAA marks rejected soundings as not active. Deeper than 900 m does not occur here.
    # Heights of drying banks (negative) would read as depths, so they are left out.
    keep = (active == 1) & (d >= 0) & (d <= 900) & (lat > s) & (lat < n) & (lon > w) & (lon < e)
    return np.column_stack([lon, lat, d])[keep], len(a)


def pixels(lon, lat, z):
    n = 256 * 2 ** z
    return (lon + 180) / 360 * n, (1 - np.arcsinh(np.tan(np.radians(lat))) / np.pi) / 2 * n


def on_full_sonar(pack, x, y):
    """True where sonar covers the whole bottom around a zoom 14 pixel, not just a line."""
    tx, ty = (x // 256).astype(int), (y // 256).astype(int)
    out = np.zeros(len(x), bool)

    def measured(i, j):
        at = pack.ix.get((256 + 14, i, j))
        if at is None:
            return np.zeros((256, 256), np.float32)
        pack.f.seek(at[0])
        return (decode(pack.f.read(at[1]))[1] >= 2).astype(np.float32)

    cache = {}
    for i, j in sorted(set(zip(tx.tolist(), ty.tolist()))):
        cache = {k: v for k, v in cache.items() if k[0] >= i - 1}
        around = [[cache.setdefault((i + a, j + b), None) for a in (-1, 0, 1)] for b in (-1, 0, 1)]
        for b in range(3):
            for a in range(3):
                if around[b][a] is None:
                    around[b][a] = cache[i + a - 1, j + b - 1] = measured(i + a - 1, j + b - 1)
        share = uniform_filter(np.block(around), 17)[256:512, 256:512]      # 17 pixels is 85 m
        at = np.flatnonzero((tx == i) & (ty == j))
        out[at] = share[(y[at] % 256).astype(int), (x[at] % 256).astype(int)] > 0.95
    return out


def first_zoom(x, y, d):
    """Zoom at which each sounding first has room for its number; 0 for never.

    Shallowest first, as on a chart: where numbers compete for space, the shoal wins.
    """
    level = np.zeros(len(d), np.uint8)
    order = np.argsort(d, kind="stable")
    w, h = LABEL
    for z in ZOOMS:
        k = 2.0 ** (z - 15)
        px, py = (x * k).tolist(), (y * k).tolist()
        taken = {}                             # one label per cell of w x h pixels

        def free(i):
            cx, cy = int(px[i] // w), int(py[i] // h)
            for a in (cx - 1, cx, cx + 1):
                for b in (cy - 1, cy, cy + 1):
                    o = taken.get((a, b))
                    if o is not None and abs(px[o] - px[i]) < w and abs(py[o] - py[i]) < h:
                        return False
            taken[cx, cy] = i
            return True

        for i in np.flatnonzero(level).tolist():       # shown further out, so shown here too
            taken[int(px[i] // w), int(py[i] // h)] = i
        for i in order[level[order] == 0].tolist():
            if free(i):
                level[i] = z
    return level


def write(x, y, d, level):
    tx, ty = (x // 256).astype(int), (y // 256).astype(int)
    order = np.lexsort((level, ty, tx))
    x, y, d, level, tx, ty = (v[order] for v in (x, y, d, level, tx, ty))
    starts = np.flatnonzero(np.r_[True, (np.diff(tx) != 0) | (np.diff(ty) != 0)])
    pts = np.empty(len(d), np.dtype([("x", "u1"), ("y", "u1"), ("d", "<u2")]))
    pts["x"], pts["y"], pts["d"] = x % 256, y % 256, np.round(d * 10)
    out = [struct.pack("<I", len(starts))]
    for a, b in zip(starts, np.r_[starts[1:], len(d)]):
        totals = [int((level[a:b] <= z).sum()) for z in ZOOMS]
        out.append(struct.pack("<7H", tx[a], ty[a], *totals) + pts[a:b].tobytes())
    text = base64.b64encode(b"".join(out)).decode()
    OUT.write_text(f"window.SOUNDINGS = '{text}';\n", newline="\n")
    return len(starts), len(text)


def main():
    if len(sys.argv) != 3:
        raise SystemExit("Usage: build_soundings.py BUILD PACK.obpack")
    folder = Path(sys.argv[1]) / "soundings"
    folder.mkdir(parents=True, exist_ok=True)
    listed = surveys()
    undated = [k for k, (year, _) in listed.items() if year is None]
    use = {k: v for k, v in listed.items() if v[0] and (v[0] >= FIRST_YEAR or k in OLDER) and k not in EXCLUDE}
    print(f"{len(listed)} surveys listed, {len(use)} used; no year, so left out: {', '.join(undated)}")
    with cf.ThreadPoolExecutor(6) as ex:
        paths = dict(zip(use, ex.map(lambda k: fetch(use[k][1], k, folder), use)))
    print("no digitized soundings:", ", ".join(k for k, p in paths.items() if p is None))

    parts, years, rows = [], [], 0
    for k, p in paths.items():
        if p is not None:
            a, n = read(p)
            parts.append(a)
            years.append(np.full(len(a), use[k][0]))
            rows += n
    lon, lat, d = np.vstack(parts).T
    year = np.concatenate(years)
    print(f"{rows} soundings in {len(parts)} files, {len(d)} usable")

    keep = ~on_full_sonar(Pack(sys.argv[2]), *pixels(lon, lat, 14))
    lon, lat, d, year = lon[keep], lat[keep], d[keep], year[keep]
    print(f"{len(d)} away from full sonar coverage")

    # Meters, close enough over this area to compare distances of 60 m
    m = np.column_stack([lon * 111320 * np.cos(np.radians(lat)), lat * 111320])
    keep = np.ones(len(d), bool)
    for y in np.unique(year)[:-1]:
        old = np.flatnonzero(year == y)
        near, _ = cKDTree(m[year > y]).query(m[old], distance_upper_bound=SUPERSEDED)
        keep[old[np.isfinite(near)]] = False
    lon, lat, d = lon[keep], lat[keep], d[keep]
    print(f"{len(d)} not superseded by a newer survey")

    x, y = pixels(lon, lat, 15)
    level = first_zoom(x, y, d)
    for z in ZOOMS:
        print(f"  zoom {z}: {((level > 0) & (level <= z)).sum()} numbers")
    s = level > 0
    tiles, size = write(x[s], y[s], d[s], level[s])
    print(f"Wrote {OUT.name}: {tiles} tiles, {size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
