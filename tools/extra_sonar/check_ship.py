#!/usr/bin/env python3
"""Compare each cruise from step 1 with NOAA's sonar, and with the other cruises.

    python tools/extra_sonar/check_ship.py PACK.obpack build [files]

PACK must be a map built without the ship data. Differences are ship depth minus the
other depth, in meters and as a share of depth. Files that step 3 leaves out are skipped.

With "files", lists single files that look wrong: candidates for EXCLUDE in 3_grid_ship.py.
Files already left out are marked, and not used as a reference for the others.
"""
import itertools
import sys
from importlib import import_module
from pathlib import Path

import numpy as np
from pyproj import Transformer

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from check_pack import Pack  # noqa: E402  (needs the path set above)

TO_LONLAT = Transformer.from_crs(26908, 4326, always_xy=True)
SAMPLE = 4000
# Differences beyond this share of depth count as wrong. The interpolated map is
# only a rough reference, but good enough to catch false depths.
LIMITS = {"NOAA": 0.05, "cruises": 0.05, "interpolated map": 0.25}


def line(name, diff, depth):
    q = np.percentile(diff, [5, 50, 95])
    p = np.percentile(100 * diff / depth, [5, 50, 95])
    print(f"{name:44s} n={len(diff):6d} depth {np.median(depth):4.0f}  median {q[1]:+6.2f} m "
          f"({q[0]:+7.2f} to {q[2]:+7.2f})   {p[1]:+5.2f}% ({p[0]:+6.2f} to {p[2]:+6.2f})")


def check_files(pack, folder):
    usable = import_module("3_grid_ship").usable
    rng = np.random.default_rng(1)
    files = [(f.stem, f.stem.split("_")[0], np.load(f)) for f in sorted(folder.glob("*.npz"))]
    for size in (8, 16):
        group = [(name, cruise, a["key"], a["median"]) for name, cruise, a in files
                 if a["size"] == size and len(a["key"]) > 100]
        good = [g for g in group if usable(g[0], g[3])]
        cruises = np.concatenate([np.full(len(key), cruise) for _, cruise, key, _ in good])
        keys, depths = np.concatenate([g[2] for g in good]), np.concatenate([g[3] for g in good])
        for name, cruise, key, depth in group:
            off = {"NOAA": [], "interpolated map": []}
            for i in rng.permutation(len(key))[:1500]:
                lon, lat = TO_LONLAT.transform((key[i] // 10_000_000 + .5) * size, (key[i] % 10_000_000 + .5) * size)
                d = pack.depth(lat, lon)
                if d and d[0] > 5:
                    off["NOAA" if d[1] else "interpolated map"].append(depth[i] / d[0] - 1)
            others = cruises != cruise
            _, i, j = np.intersect1d(key, keys[others], return_indices=True)
            off["cruises"] = depth[i] / depths[others][j] - 1
            for reference, v in off.items():
                bad = np.abs(np.asarray(v)) > LIMITS[reference]
                if len(v) >= 100 and bad.mean() > 0.1:
                    print(f"{'' if usable(name, depth) else 'LEFT OUT '}{name}: {bad.mean():.0%} of {len(v)} cells differ from "
                          f"{reference} by over {LIMITS[reference]:.0%}, median {np.median(v):+.1%}, "
                          f"depth {np.median(depth):.0f} m")


def main():
    pack, folder = Pack(sys.argv[1]), Path(sys.argv[2]) / "ship"
    usable = import_module("3_grid_ship").usable
    if "files" in sys.argv[3:]:
        return check_files(pack, folder)
    rng = np.random.default_rng(1)
    cruises = {}
    for f in sorted(folder.glob("*.npz")):
        a = np.load(f)
        if usable(f.stem, a["median"]):
            cruises.setdefault(("_".join(f.stem.split("_")[:2]), int(a["size"])), []).append((a["key"], a["median"]))
    grids, everything = {}, []
    print("Against measured bottom already in the map")
    for (name, size), parts in cruises.items():
        key = np.concatenate([p[0] for p in parts])
        depth = np.concatenate([p[1] for p in parts]).astype("f8")
        keep = depth > 5
        key, first = np.unique(key[keep], return_index=True)
        depth = depth[keep][first]
        grids[name, size] = key, depth
        pairs = []
        for i in rng.permutation(len(key))[:SAMPLE * 5]:
            lon, lat = TO_LONLAT.transform((key[i] // 10_000_000 + .5) * size, (key[i] % 10_000_000 + .5) * size)
            d = pack.depth(lat, lon)
            if d and d[1] and d[0] > 5:
                pairs.append((depth[i], d[0]))
                if len(pairs) == SAMPLE:
                    break
        if len(pairs) < 30:
            print(f"{name:44s} only {len(pairs)} overlapping points")
        else:
            a = np.array(pairs)
            everything.append(a[:1000])                  # so that no cruise dominates the total
            line(name, a[:, 0] - a[:, 1], a[:, 1])
    a = np.concatenate(everything)
    line("All cruises", a[:, 0] - a[:, 1], a[:, 1])
    print("Against each other")
    for (a, b) in itertools.combinations(grids, 2):
        if a[1] == b[1]:
            _, i, j = np.intersect1d(grids[a][0], grids[b][0], return_indices=True)
            if len(i) > 200:
                line(f"{a[0]} - {b[0]}", grids[a][1][i] - grids[b][1][j], grids[b][1][j])


if __name__ == "__main__":
    main()
