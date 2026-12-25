#!/usr/bin/env python3
"""Assemble chart and depth tiles into one map file.

    python tools/make_pack.py build OUT.obpack [--partial]

Refuses to build from an incomplete chart or depth set unless --partial is given,
because on screen a missing block looks the same as open water.
See pack.js for the file layout.
"""
import argparse
import io
import json
import struct
import time
from pathlib import Path

import numpy as np
from PIL import Image

import build_depth as bd
import fetch_chart as fc

CHART, DEPTH = 0, 1


def read_tiles(path):
    """Yield zoom, x, y, bytes from a .tiles file written by build_depth.py."""
    b, o = path.read_bytes(), 0
    while o < len(b):
        z, x, y, n = struct.unpack_from("<4I", b, o)
        yield z, x, y, b[o + 16:o + 16 + n]
        o += 16 + n


def decode(blob):
    """Tile bytes back to depth (m) and mask, without the border."""
    a = np.asarray(Image.open(io.BytesIO(blob))).astype(np.int32)[1:257, 1:257]
    d = (a[..., 0] * 256 + a[..., 1]) * bd.UNIT - bd.ZERO
    return np.where(a[..., 2] > 50, d, np.nan).astype(np.float32), (a[..., 2] // 100).astype(np.uint8)


def overviews(z11):
    """Zooms 10 to 8, averaged down from the zoom 11 tiles."""
    xs, ys = [k[0] for k in z11], [k[1] for k in z11]
    x0, y0 = min(xs) // 8 * 8, min(ys) // 8 * 8           # align to a zoom 8 tile
    nx, ny = (max(xs) - x0) // 8 * 8 + 8, (max(ys) - y0) // 8 * 8 + 8
    d = np.full((ny * 256, nx * 256), np.nan, np.float32)
    m = np.zeros(d.shape, np.uint8)
    for (x, y), blob in z11.items():
        s = np.s_[(y - y0) * 256:(y - y0) * 256 + 256, (x - x0) * 256:(x - x0) * 256 + 256]
        d[s], m[s] = decode(blob)
    for z in (10, 9, 8):
        d, m = bd.halve(d, m)
        x0, y0 = x0 // 2, y0 // 2
        dp, mp = np.pad(d, 1, constant_values=np.nan), np.pad(m, 1)
        for j in range(d.shape[0] // 256):
            for i in range(d.shape[1] // 256):
                s = np.s_[j * 256:j * 256 + 258, i * 256:i * 256 + 258]
                if mp[s].any():
                    yield z, x0 + i, y0 + j, bd.encode(dp[s], mp[s])


def write_pack(path, recs, info):
    """Write (layer, z, x, y, bytes or file) records as one pack. Returns its size."""
    recs = sorted(recs, key=lambda r: r[:4])
    assert len({r[:4] for r in recs}) == len(recs), "duplicate tile"
    sizes = [len(r[4]) if isinstance(r[4], bytes) else r[4].stat().st_size for r in recs]
    start = 12 + 1024 + 4 + 24 * len(recs)
    total = start + sum(sizes)
    # The header states the total size, so it is padded to a fixed width
    head = json.dumps({**info, "total_bytes": total}).encode().ljust(1024)
    assert len(head) == 1024
    tmp = path.with_suffix(".tmp")
    with tmp.open("wb") as f:
        f.write(b"OBPACK01" + struct.pack("<I", 1024) + head + struct.pack("<I", len(recs)))
        offset = start
        for r, n in zip(recs, sizes):
            f.write(struct.pack("<6I", r[0] * 256 + r[1], r[2], r[3], n, offset & 0xFFFFFFFF, offset >> 32))
            offset += n
        for r in recs:
            f.write(r[4] if isinstance(r[4], bytes) else r[4].read_bytes())
        assert f.tell() == total
    tmp.replace(path)
    return total


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("build", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--partial", action="store_true")
    a = ap.parse_args()

    water = [tuple(map(float, ln.split()[1:5])) for ln in (a.build / "tiles.txt").read_text().splitlines()]
    water = [w for w in water if w[2] - w[0] < 0.5]
    want = [(z, x, y) for z in range(8, 15) for x, y in fc.plan(z, water)]
    missing = [w for w in want if not (a.build / "chart" / str(w[0]) / f"{w[1]}_{w[2]}.done").exists()]
    parts = list((a.build / "depth").glob("*.part"))
    print(f"chart blocks {len(want) - len(missing)}/{len(want)}, depth chunks unfinished: {len(parts)}")
    if (missing or parts) and not a.partial:
        raise SystemExit("INCOMPLETE. Finish the downloads and builds, or pass --partial for a test pack.")

    recs, z11 = [], {}                       # (layer, z, x, y, source)
    for f in sorted((a.build / "depth").glob("*.tiles")):
        for z, x, y, blob in read_tiles(f):
            recs.append((DEPTH, z, x, y, blob))
            if z == 11:
                z11[x, y] = blob
    recs += [(DEPTH, *t) for t in overviews(z11)]
    for z in range(8, 15):
        for f in (a.build / "chart" / str(z)).glob("*.png"):
            x, y = map(int, f.stem.split("_"))
            recs.append((CHART, z, x, y, f))
    info = {"title": "Juneau, Lynn Canal, Icy Strait and Cross Sound", "built": time.strftime("%Y-%m-%d"),
            "partial": bool(missing or parts), "bbox_swne": fc.BBOX,
            "credit": "Bathymetry: NOAA BlueTopo shifted to MLLW, NOAA survey H14230, USGS Open-File Report 02-391, "
                      "and ship sonar archived at NOAA NCEI. Chart: NOAA ENC. Not for navigation."}
    total = write_pack(a.out, recs, info)
    by = {}
    for r in recs:
        k = ("chart", "depth")[r[0]], r[1]
        by[k] = by.get(k, 0) + 1
    for (layer, z), n in sorted(by.items()):
        print(f"  {layer} z{z:<2} {n:6d} tiles")
    print(f"Wrote {a.out}: {len(recs)} tiles, {total/1e6:.0f} MB{' PARTIAL' if info['partial'] else ''}")


if __name__ == "__main__":
    main()
