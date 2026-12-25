#!/usr/bin/env python3
"""Turn BlueTopo and the extra sonar into depth tiles (MLLW) for Bottom Mapper.

    python tools/build_depth.py build [--only X Y]

Each tile is a 258 x 258 lossless WebP: 256 px plus a 1 px border, so the app can
shade the bottom without seams. Pixels hold numbers, not colors:
    R, G   (depth + 50 m) / 0.02 m, high byte then low byte; depth is meters
           below MLLW, positive down
    B      0 no data, 100 filled in between survey lines, 200 measured bottom
Zooms 11-14 everywhere; zoom 15 (2.5 m on the ground) only where the sonar grid is
near 4 m, because magnifying anything coarser adds file size, not detail.
Zooms 8-10 come from make_pack.py.
"""
import argparse
import concurrent.futures as cf
import io
import math
import shutil
import struct
import subprocess
import tempfile
import time
import warnings
from pathlib import Path

import numpy as np
from PIL import Image

from datum import offset_model
from fetch_chart import BBOX

HERE = Path(__file__).resolve().parent
UNIT, ZERO, R = 0.02, 50.0, 20037508.342789244
LAND = -6.0      # meters; BlueTopo includes some shore topography. Higher than 6 m above
                 # MLLW (about the highest tides here) is land, not bottom, so it is dropped.
WORKERS = 7              # each needs up to 2.5 GB of memory
# Sonar that BlueTopo lacks, prepared by extra_sonar/. Already on MLLW.
# (name, highest mask class it replaces, class it gets). Later ones win over earlier ones.
SOURCES = [("ship_coarse", 1, 2), ("ship_fine", 1, 2), ("glacier_bay", 2, 2), ("graves_harbor", 2, 3)]


def lonlat(z, px, py):
    """Web Mercator pixel (256 px tiles) at zoom z to lon, lat."""
    n = 256 * 2 ** z
    return px / n * 360 - 180, np.degrees(np.arctan(np.sinh(math.pi * (1 - 2 * py / n))))


def encode(depth, mask):
    """One tile as WebP bytes, in the pixel format described above."""
    ok = np.isfinite(depth) & (mask > 0)
    v = np.where(ok, np.round((np.where(ok, depth, 0) + ZERO) / UNIT), 0)
    if v.max() > 65535 or v.min() < 0:
        raise ValueError(f"depth out of range: {np.nanmin(depth)} to {np.nanmax(depth)}")
    v = v.astype(np.uint16)
    rgb = np.dstack([v >> 8, v & 255, np.where(ok, np.where(mask >= 2, 200, 100), 0)]).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(rgb).save(buf, "WEBP", lossless=True, quality=40, method=3)
    return buf.getvalue()


def halve(d, m):
    """Next zoom out: mean depth of the valid pixels; measured only if at least half were."""
    q = lambda a: a.reshape(a.shape[0] // 2, 2, a.shape[1] // 2, 2).swapaxes(1, 2).reshape(a.shape[0] // 2, a.shape[1] // 2, 4)
    d4, m4 = q(d), q(m)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)      # all-NaN blocks are just land
        dd = np.nanmean(d4, axis=2)
    mm = np.where((m4 >= 2).sum(2) >= 2, 2, 1)
    return dd, np.where(np.isfinite(dd), mm, 0).astype(np.uint8)


def chunk(args):
    """Build every tile inside one zoom 10 tile and write them to one .tiles file."""
    build, cx, cy = args
    out = build / "depth" / f"{cx}_{cy}.tiles"
    if out.exists():
        return cx, cy, "have", 0, 0
    tmp = Path(tempfile.mkdtemp(prefix="ob_"))
    try:
        p = subprocess.run(["Rscript", str(HERE / "warp_chunk.R"), str(build), str(cx), str(cy), str(tmp)],
                           capture_output=True, text=True)
        if p.returncode:
            raise RuntimeError(p.stderr[-500:])
        z = np.fromfile(tmp / "z.bin", "<f4").reshape(8224, 8224)
        m = np.fromfile(tmp / "m.bin", np.uint8).reshape(8224, 8224)
        extra = {}
        for name, *_ in SOURCES:
            e = np.fromfile(tmp / f"{name}.bin", "<f4").reshape(8224, 8224)
            if np.isfinite(e).any():
                extra[name] = e
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    if not np.isfinite(z).any() and not extra:
        out.write_bytes(b"")
        return cx, cy, "empty", 0, 0
    m = np.where(np.isfinite(z), np.maximum(m, 1), 0).astype(np.uint8)
    # Datum shift on a coarse grid, then bilinear: it varies over tens of km
    g = np.linspace(0, 8223, 18)
    gx, gy = np.meshgrid(g, g)
    lo, la = lonlat(15, cx * 8192 + gx - 16, cy * 8192 + gy - 16)
    c = offset_model()(np.column_stack([lo.ravel(), la.ravel()])).reshape(18, 18).astype(np.float32)
    off = np.asarray(Image.fromarray(c).resize((8224, 8224), Image.BILINEAR))
    d = -(z - off)                                  # elevation up on NAVD88 -> depth down on MLLW
    del z
    d[d < LAND] = np.nan
    m[~np.isfinite(d)] = 0
    was, before = m.copy(), d.copy()
    for name, replaces, becomes in SOURCES:
        if name in extra:
            e = extra.pop(name)
            use = np.isfinite(e) & (was <= replaces)
            if name.startswith("ship"):
                # Remnants of false bottom, far below the soundings either side. Ship depths
                # shallower than expected are always kept: they could be a pinnacle
                use &= ~(-e - before > np.maximum(0.4 * before, 30))
            d[use], m[use] = -e[use], becomes
    n = total = 0
    with out.with_suffix(".part").open("wb") as f:
        pad = 16
        for zoom in range(15, 10, -1):
            k = 2 ** (zoom - 10)
            for i in range(k):
                for j in range(k):
                    s = np.s_[pad + j * 256 - 1:pad + j * 256 + 257, pad + i * 256 - 1:pad + i * 256 + 257]
                    mt = m[s]
                    if not mt.any() or (zoom == 15 and (mt == 3).mean() < 0.02):
                        continue
                    blob = encode(d[s], mt)
                    f.write(struct.pack("<4I", zoom, cx * k + i, cy * k + j, len(blob)) + blob)
                    n, total = n + 1, total + len(blob)
            d, m = halve(d, m)
            pad //= 2
    out.with_suffix(".part").replace(out)
    return cx, cy, "ok", n, total


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("build", type=Path)
    ap.add_argument("--only", nargs=2, type=int)
    a = ap.parse_args()
    (a.build / "depth").mkdir(exist_ok=True)
    if not (a.build / "mask.vrt").exists():
        subprocess.run(["Rscript", str(HERE / "warp_chunk.R"), str(a.build), "setup"], check=True)
    todo = set()
    for ln in (a.build / "tiles.txt").read_text().splitlines():
        w, s, e, n = map(float, ln.split()[1:5])
        fx = lambda lon: int((lon + 180) / 360 * 1024)
        fy = lambda lat: int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * 1024)
        # Clip to the app's box: a few offshore tiles run far outside it
        w, e, s, n = max(w, BBOX[1]), min(e, BBOX[3]), max(s, BBOX[0]), min(n, BBOX[2])
        todo |= {(x, y) for x in range(fx(w), fx(e) + 1) for y in range(fy(n), fy(s) + 1)}
    if a.only:
        todo = {tuple(a.only)}
    t0 = time.time()
    with cf.ProcessPoolExecutor(min(WORKERS, len(todo))) as ex:
        for i, r in enumerate(ex.map(chunk, [(a.build, *t) for t in sorted(todo)]), 1):
            print(i, len(todo), *r, f"{time.time()-t0:.0f} s", flush=True)


if __name__ == "__main__":
    main()
