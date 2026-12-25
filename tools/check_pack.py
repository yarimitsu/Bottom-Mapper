#!/usr/bin/env python3
"""Check depths in a finished pack against NOAA surveys and charted soundings.

    python tools/check_pack.py PACK.obpack build

Uses the matched points that datum_points/3_match_depths.R leaves in BUILD/datum,
and reads the pack the way the app does.
"""
import csv
import io
import json
import math
import struct
import sys
from pathlib import Path

import numpy as np
from PIL import Image


class Pack:
    """Read-only access to a map file."""

    def __init__(self, path):
        self.f = open(path, "rb")
        assert self.f.read(8) == b"OBPACK01"
        n = struct.unpack("<I", self.f.read(4))[0]
        self.head = json.loads(self.f.read(n))
        c = struct.unpack("<I", self.f.read(4))[0]
        a = np.frombuffer(self.f.read(24 * c), "<u4").reshape(-1, 6).astype(np.int64)
        self.ix = {(r[0], r[1], r[2]): (r[4] + (r[5] << 32), r[3]) for r in a.tolist()}
        self.cache = {}

    def depth(self, lat, lon):
        """(depth m, measured?, zoom) or None"""
        for z in (15, 14):
            n = 2 ** z
            fx = (lon + 180) / 360 * n
            fy = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n
            k = (256 + z, int(fx), int(fy))
            if k not in self.ix:
                continue
            if k not in self.cache:
                o, m = self.ix[k]
                self.f.seek(o)
                self.cache[k] = np.asarray(Image.open(io.BytesIO(self.f.read(m))))
            r, g, b = map(int, self.cache[k][int(fy % 1 * 256) + 1, int(fx % 1 * 256) + 1])
            return ((r * 256 + g) * 0.02 - 50, b >= 150, z) if b >= 50 else None
        return None


def compare(pack, name, rows):
    """Print app depth minus source depth for up to 6000 random rows."""
    rng = np.random.default_rng(1)
    rows = [rows[i] for i in rng.permutation(len(rows))[:6000]]
    diffs, missing = {"measured": [], "estimated": []}, 0
    for r in rows:
        source = float(r["dep"]) if "dep" in r else -float(r["mllw"])
        d = pack.depth(float(r["lat"]), float(r["lon"]))
        if d is None:
            missing += 1
        else:
            diffs["measured" if d[1] else "estimated"].append(d[0] - source)
    print(f"{name}: {len(rows)} points, {missing} with no data in the map")
    for kind, v in diffs.items():
        if v:
            q = np.percentile(v, [5, 50, 95])
            print(f"   {kind:9s} n={len(v):5d}  median {q[1]:+.2f} m, middle 90% {q[0]:+.2f} to {q[2]:+.2f}")


def main():
    if len(sys.argv) != 3:
        raise SystemExit("Usage: check_pack.py PACK.obpack BUILD")
    pack = Pack(sys.argv[1])
    print(pack.head["title"], "| built", pack.head["built"], "| partial:", pack.head["partial"])
    for name in ("surveys", "charts"):
        files = sorted((Path(sys.argv[2]) / "datum").glob(f"{name}_*.csv"))
        if not files:
            raise SystemExit(f"No {name}_*.csv; run tools/datum_points/ first")
        compare(pack, name, [r for f in files for r in csv.DictReader(f.open())])


if __name__ == "__main__":
    main()
