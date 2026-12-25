#!/usr/bin/env python3
"""Combine the ship lines from step 1 into two grids: 8 m (EM710) and 16 m (EM302, EM122).

    python tools/extra_sonar/3_grid_ship.py build

Cruises differ from each other by 1 to 3 m, so averaging them would leave false ridges
along every swath edge. Each cell takes the preferred cruise that covers it, and changes
over to the next one gradually across FEATHER cells. No depth is shifted to make cruises agree.
"""
import concurrent.futures as cf
import sys
from pathlib import Path

import numpy as np
from scipy import ndimage

BLOCK = 2048                    # cells
WORKERS = 6
MARGIN = 32                     # cells around a block, so cleaning and feathering work across edges
FEATHER = 12                    # cells
MIN_DEPTH = 5.0                 # m; ships do not go shallower, so shallower values are noise
MAX_DEPTH = 1300.0              # m; the deepest water in the area is about 1,240 m
MAX_STEP = 0.10                 # share of depth a cell may differ from the median of its neighbors
# Best agreement with NOAA's sonar first (check_ship.py)
CRUISES = ["SKQ201503T", "SKQ202217T", "HLY19TD", "HLY10TE", "SKQ201502T", "HLY14TE", "HLY15TD", "TN263",
           "HLY17TE", "HLY18TE"]
# Left out after check_ship.py: more than a tenth of their cells are over 5% off NOAA's sonar
EXCLUDE = {
    "HLY14TE_EM122_0181_20140907_193240_HEALY", "HLY14TE_EM122_0182_20140907_200241_HEALY",
    "HLY14TE_EM122_0187_20140907_223241_HEALY", "HLY14TE_EM122_0188_20140907_230241_HEALY",
    "HLY14TE_EM122_0190_20140908_000240_HEALY", "SKQ202217T_EM302_0045_20221209_154535_Sikuliaq",
}
HEADER = """ENVI
samples = {n}
lines = {n}
bands = 1
header offset = 0
data type = 4
interleave = bsq
byte order = 0
map info = {{UTM, 1, 1, {west}, {north}, {size}, {size}, 8, North, North America 1983, units=Meters}}
data ignore value = -9999
"""


def usable(name, depth):
    """False for a listed file, and for one with mostly false depths (several read 3,000 m and more)."""
    return name not in EXCLUDE and len(depth) > 0 and np.mean(depth > MAX_DEPTH) < 0.5


def combine(files):
    """x, y, depth over all files of one cruise; repeat passes are averaged by number of soundings."""
    parts = [np.load(f) for f in files]
    key = np.concatenate([p["key"] for p in parts])
    depth = np.concatenate([p["median"] for p in parts]).astype("f8")
    count = np.concatenate([p["count"] for p in parts]).astype("f8")
    key, inverse = np.unique(key, return_inverse=True)
    depth = np.bincount(inverse, depth * count) / np.bincount(inverse, count)
    keep = (depth > MIN_DEPTH) & (depth < MAX_DEPTH)
    return key[keep] // 10_000_000, key[keep] % 10_000_000, depth[keep]


def clean(g):
    """Drop spikes, then fill cells that have sonar on most sides."""
    valid = np.isfinite(g)
    around = ndimage.uniform_filter(valid.astype("f8"), 5) * 25
    mean = ndimage.uniform_filter(np.where(valid, g, 0).astype("f8"), 5) * 25 / np.maximum(around, 1)
    # Only cells near a possible spike need the slower median
    drop = valid & (around < 6)
    for j, i in np.argwhere(valid & (np.abs(g - mean) > MAX_STEP / 2 * mean)):
        middle = np.nanmedian(g[max(j - 2, 0):j + 3, max(i - 2, 0):i + 3])
        drop[j, i] |= abs(g[j, i] - middle) > MAX_STEP * middle
    g = np.where(drop, np.nan, g)
    for _ in range(2):
        ok = np.isfinite(g)
        n = ndimage.uniform_filter(ok.astype("f8"), 3) * 9
        s = ndimage.uniform_filter(np.where(ok, g, 0).astype("f8"), 3) * 9
        g = np.where(~ok & (n > 4.5), s / np.maximum(n, 1), g)
    return g


def merge(layers):
    """Preferred cruise on top, fading into what lies under it."""
    out = layers[-1]
    for g in reversed(layers[:-1]):
        ok = np.isfinite(g)
        w = np.minimum(ndimage.distance_transform_edt(ok) / FEATHER, 1)
        both = ok & np.isfinite(out)
        out = np.where(both, w * np.where(ok, g, 0) + (1 - w) * np.where(both, out, 0), np.where(ok, g, out))
    return out


def block(args):
    """Clean and merge the cruises that cross one block, and write it. Returns the cells filled."""
    out, bx, by, size, parts = args
    n = BLOCK + 2 * MARGIN
    layers = []
    for i, j, depth in parts:
        g = np.full((n, n), np.nan)
        g[j, i] = depth
        layers.append(clean(g))
    g = merge(layers)[MARGIN:-MARGIN, MARGIN:-MARGIN]
    np.where(np.isfinite(g), -g, -9999).astype("<f4").tofile(out / f"{bx}_{by}.bin")
    (out / f"{bx}_{by}.hdr").write_text(HEADER.format(
        n=BLOCK, west=bx * BLOCK * size, north=(by + 1) * BLOCK * size, size=size))
    return np.isfinite(g).sum()


def main():
    build = Path(sys.argv[1])
    for size, name in ((8, "ship_fine"), (16, "ship_coarse")):
        files = [f for f in sorted((build / "ship").glob("*.npz"))
                 if int(np.load(f)["size"]) == size and usable(f.stem, np.load(f)["median"])]
        unknown = {f.stem.split("_")[0] for f in files} - set(CRUISES)
        if unknown:
            raise SystemExit(f"Not in CRUISES, check them first: {unknown}")
        lines = [combine(c) for c in ([f for f in files if f.stem.startswith(name)] for name in CRUISES) if c]
        out = build / "extra" / name
        out.mkdir(parents=True, exist_ok=True)
        for old in [*out.glob("*.bin"), *out.glob("*.hdr")]:
            old.unlink()
        blocks = {b for x, y, _ in lines for b in map(tuple, np.unique(np.column_stack([x // BLOCK, y // BLOCK]), axis=0))}
        jobs = []
        for bx, by in sorted(blocks):
            x0, y0, n = bx * BLOCK - MARGIN, by * BLOCK - MARGIN, BLOCK + 2 * MARGIN
            parts = []
            for x, y, depth in lines:
                s = (x >= x0) & (x < x0 + n) & (y >= y0) & (y < y0 + n)
                if s.any():
                    parts.append((x[s] - x0, y0 + n - 1 - y[s], depth[s]))
            jobs.append((out, bx, by, size, parts))
        with cf.ProcessPoolExecutor(WORKERS) as ex:
            cells = sum(ex.map(block, jobs))
        print(name, len(files), "files,", len(blocks), "blocks,", round(cells * size ** 2 / 1e6), "km2", flush=True)


if __name__ == "__main__":
    main()
