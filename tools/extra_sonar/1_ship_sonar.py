#!/usr/bin/env python3
"""Depths from research ships that crossed the area with a Kongsberg multibeam running.

    python tools/extra_sonar/1_ship_sonar.py build

NCEI archives these files raw, and BlueTopo does not include them. For each file:
download, read the depths, correct for tide to MLLW, and keep the median depth of
each grid cell in build/ship/. The raw file is then deleted. Finished files are
skipped, so rerunning resumes.
"""
import concurrent.futures as cf
import datetime as dt
import gzip
import json
import os
import struct
import sys
from pathlib import Path

import numpy as np
import requests
from pyproj import Transformer

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from fetch_chart import BBOX  # noqa: E402  (needs the path set above)

FILES = "https://gis.ngdc.noaa.gov/arcgis/rest/services/multibeam_files/MapServer/0/query"
ARCHIVE = "https://data.ngdc.noaa.gov/platforms/"
TIDES = "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter"
GAUGES = {"9452634": -136.3469, "9452210": -134.4117}    # Elfin Cove, Juneau: longitude
# Grid cell in meters. The EM710 is a finer sonar than the deep-water EM122 and EM302.
CELL = {"EM710": 8, "EM302": 16, "EM122": 16}
MAX_SLANT = 1.75                                         # across-track / depth; 60 degrees off vertical
WORKERS = 5
UTM = Transformer.from_crs(4326, 26908, always_xy=True)
BEAM = np.dtype([("z", "<f4"), ("across", "<f4"), ("along", "<f4"), ("window", "<u2"), ("quality", "u1"),
                 ("angle", "i1"), ("detection", "u1"), ("cleaning", "i1"), ("strength", "<i2")])


def list_files():
    south, west, north, east = BBOX
    out = []
    while True:
        r = requests.get(FILES, timeout=60, params={
            "where": "MBIO_FORMAT_ID='58'", "geometry": f"{west},{south},{east},{north}",
            "geometryType": "esriGeometryEnvelope", "inSR": 4326, "spatialRel": "esriSpatialRelIntersects",
            "outFields": "SURVEY_NAME,DATA_FILE,INSTRUMENT", "returnGeometry": "false", "orderByFields": "OBJECTID",
            "resultOffset": len(out), "f": "json"}).json()
        out += [f["attributes"] for f in r["features"]]
        if not r.get("exceededTransferLimit"):
            return out


def seconds(yyyymmdd, ms):
    day = dt.datetime(yyyymmdd // 10000, yyyymmdd // 100 % 100, yyyymmdd % 100, tzinfo=dt.timezone.utc)
    return day.timestamp() + ms / 1000


def read_all(path):
    """lon, lat, depth below the waterline, time, slant of every accepted sounding in the area.

    Uses two kinds of datagram: P (position) and X (depths relative to the sonar).
    """
    with gzip.open(path) as f:
        b = f.read()
    south, west, north, east = BBOX
    fixes, pings = [], []
    i = 0
    while i + 16 <= len(b):
        length = struct.unpack_from("<I", b, i)[0]
        end = i + 4 + length
        if not 12 < length < 200_000 or b[i + 4] != 2 or end > len(b) or b[end - 3] != 3:
            i += 1                                       # damaged stretch: look for the next datagram
            continue
        kind = b[i + 5]
        if kind in (0x50, 0x58):
            t = seconds(*struct.unpack_from("<II", b, i + 8))
        if kind == 0x50:
            lat, lon = struct.unpack_from("<ii", b, i + 20)
            system = b[i + 36] & 3
            fixes.append((t, lat / 2e7, lon / 1e7, system))
        elif kind == 0x58:
            heading, _, sonar_depth, beams = struct.unpack_from("<HHfH", b, i + 20)
            a = np.frombuffer(b, BEAM, beams, i + 40)
            a = a[(a["detection"] & 0x80 == 0) & (a["z"] > 0)]
            pings.append((t, np.radians(heading / 100), sonar_depth, a))
        i = end
    if len(fixes) < 2 or not pings:
        return None
    p = np.array(fixes)
    p = p[p[:, 3] == p[0, 3]]                            # one positioning system only
    p = p[np.argsort(p[:, 0])]
    t = np.array([q[0] for q in pings])
    lat, lon = np.interp(t, p[:, 0], p[:, 1]), np.interp(t, p[:, 0], p[:, 2])
    j = np.clip(np.searchsorted(p[:, 0], t), 1, len(p) - 1)
    good = (p[j, 0] - p[j - 1, 0] < 10) & (lat > south) & (lat < north) & (lon > west) & (lon < east)
    out = []
    for k in np.flatnonzero(good):
        _, h, sonar_depth, a = pings[k]
        x = a["along"] * np.sin(h) + a["across"] * np.cos(h)
        y = a["along"] * np.cos(h) - a["across"] * np.sin(h)
        m_lat = 111132.95 - 559.85 * np.cos(2 * np.radians(lat[k]))
        m_lon = 111412.84 * np.cos(np.radians(lat[k])) - 93.5 * np.cos(3 * np.radians(lat[k]))
        out.append(np.column_stack([lon[k] + x / m_lon, lat[k] + y / m_lat, a["z"] + sonar_depth,
                                    np.full(len(a), t[k]), np.abs(a["across"]) / a["z"]]))
    return np.concatenate(out) if out else None


def tide_day(gauge, day, folder):
    """Times and observed water level (m above MLLW) for one day, kept on disk."""
    path = folder / f"tide_{gauge}_{day}.json"
    if not path.exists():
        r = requests.get(TIDES, timeout=60, params={
            "begin_date": day, "end_date": day, "station": gauge, "product": "water_level", "datum": "MLLW",
            "units": "metric", "time_zone": "gmt", "format": "json"}).json()
        rows = [(x["t"], float(x["v"])) for x in r.get("data", []) if x["v"]]
        if len(rows) < 200:                              # a full day has 240
            raise ValueError(f"tide record for {gauge} on {day} is incomplete")
        tmp = path.with_suffix(f".{os.getpid()}")
        tmp.write_text(json.dumps(rows))
        tmp.replace(path)
    rows = json.loads(path.read_text())
    t = [dt.datetime.strptime(a, "%Y-%m-%d %H:%M").replace(tzinfo=dt.timezone.utc).timestamp() for a, _ in rows]
    return np.array(t), np.array([v for _, v in rows])


def tide(t, lon, folder):
    """Water level at each sounding: linear in longitude between the two gauges, constant beyond them."""
    days = [dt.datetime.fromtimestamp(int(d) * 86400, dt.timezone.utc).strftime("%Y%m%d")
            for d in np.unique(t // 86400)]
    level = []
    for gauge in GAUGES:
        parts = [tide_day(gauge, d, folder) for d in days]
        level.append(np.interp(t, np.concatenate([p[0] for p in parts]), np.concatenate([p[1] for p in parts])))
    west, east = GAUGES.values()
    w = np.clip((lon - west) / (east - west), 0, 1)
    return (1 - w) * level[0] + w * level[1]


def cells(lon, lat, depth, size):
    """Median depth and number of soundings in each UTM zone 8 grid cell."""
    e, n = UTM.transform(lon, lat)
    key = np.floor(e / size).astype(np.int64) * 10_000_000 + np.floor(n / size).astype(np.int64)
    order = np.lexsort((depth, key))
    key, depth = key[order], depth[order]
    key, start, count = np.unique(key, return_index=True, return_counts=True)
    median = (depth[start + (count - 1) // 2] + depth[start + count // 2]) / 2
    return key, median.astype("f4"), count.astype("i4")


def process(f, folder):
    sonar = next(k for k in CELL if k in f["INSTRUMENT"])
    name = f"{f['SURVEY_NAME']}_{sonar}_{Path(f['DATA_FILE']).name.split('.')[0]}"
    done = folder / f"{name}.npz"
    if done.exists():
        return name, "have"
    raw = folder / f"{name}.raw"
    try:
        with requests.get(ARCHIVE + f["DATA_FILE"], stream=True, timeout=60) as r:
            r.raise_for_status()
            with raw.open("wb") as out:
                for block in r.iter_content(1 << 20):
                    out.write(block)
        d = read_all(raw)
        if d is not None:
            d = d[d[:, 4] < MAX_SLANT]
        if d is None or not len(d):
            key, median, count = np.empty(0, "i8"), np.empty(0, "f4"), np.empty(0, "i4")
        else:
            key, median, count = cells(d[:, 0], d[:, 1], d[:, 2] - tide(d[:, 3], d[:, 0], folder), CELL[sonar])
        np.savez_compressed(done, key=key, median=median, count=count, size=CELL[sonar])
        return name, f"ok {len(key)} cells"
    except (requests.RequestException, OSError, EOFError, ValueError, struct.error) as e:
        return name, f"FAILED {type(e).__name__}: {e}"
    finally:
        raw.unlink(missing_ok=True)


def main():
    folder = Path(sys.argv[1]) / "ship"
    folder.mkdir(parents=True, exist_ok=True)
    files = list_files()
    print(len(files), "files", flush=True)
    failed = 0
    with cf.ProcessPoolExecutor(WORKERS) as ex:
        for job in cf.as_completed([ex.submit(process, f, folder) for f in files]):
            name, result = job.result()
            failed += result.startswith("FAILED")
            print(name, result, flush=True)
    print("DONE, failed:", failed)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
