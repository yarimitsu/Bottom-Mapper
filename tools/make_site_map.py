#!/usr/bin/env python3
"""Prepare a finished map file for the website.

    python tools/make_site_map.py build/ocean_bight_juneau.obpack

Writes to map/:
    VERSION/00.bin ...  the map in 16 MB pieces, because GitHub refuses files over 100 MB
    index.json          which version is current, and the SHA-256 of each piece
    preview.js          a small map for index.html opened by double-click, when the
                        browser does not let a page read other files
VERSION is the build date plus a checksum, so pieces of two maps can never mix.
"""
import base64
import hashlib
import json
import struct
import sys
import tempfile
from pathlib import Path

import numpy as np

from fetch_chart import to_tile
from make_pack import write_pack

MAP = Path(__file__).resolve().parents[1] / "map"
PIECE = 16_000_000
OVERVIEW = 10                               # zooms up to here are included whole
DETAIL = (58.33, -135.92, 58.42, -135.74)   # south, west, north, east: Icy Strait near Gustavus


def read_pack(path):
    """Header and [(layer, z, x, y, bytes)] of the tiles the preview needs."""
    boxes = {}
    for z in range(OVERVIEW + 1, 16):
        x0, y0 = to_tile(DETAIL[2], DETAIL[1], z)
        x1, y1 = to_tile(DETAIL[0], DETAIL[3], z)
        boxes[z] = int(x0), int(y0), int(x1), int(y1)
    recs = []
    with path.open("rb") as f:
        assert f.read(8) == b"OBPACK01", "not a map file"
        head = json.loads(f.read(struct.unpack("<I", f.read(4))[0]))
        n = struct.unpack("<I", f.read(4))[0]
        index = np.frombuffer(f.read(24 * n), "<u4").reshape(-1, 6).tolist()
        for lz, x, y, size, low, high in index:
            layer, z = divmod(lz, 256)
            if z > OVERVIEW:
                x0, y0, x1, y1 = boxes[z]
                if not (x0 <= x <= x1 and y0 <= y <= y1):
                    continue
            f.seek(low + (high << 32))
            recs.append((layer, z, x, y, f.read(size)))
    return head, recs


def main():
    pack = Path(sys.argv[1])
    head, recs = read_pack(pack)
    if head["partial"]:
        raise SystemExit("This map file is incomplete. Build it again without --partial.")
    with pack.open("rb") as f:
        whole = hashlib.file_digest(f, "sha256").hexdigest()
    version = f"{head['built']}-{whole[:8]}"
    out = MAP / version
    out.mkdir(parents=True, exist_ok=True)
    hashes = []
    with pack.open("rb") as f:
        while piece := f.read(PIECE):
            (out / f"{len(hashes):02d}.bin").write_bytes(piece)
            hashes.append(hashlib.sha256(piece).hexdigest())
    (MAP / "index.json").write_text(json.dumps(
        {"version": version, "built": head["built"], "bytes": head["total_bytes"], "piece_bytes": PIECE,
         "sha256": hashes}, indent=1) + "\n", newline="\n")

    with tempfile.TemporaryDirectory() as tmp:
        small = Path(tmp) / "preview.obpack"
        write_pack(small, recs, {**head, "title": "Preview: overview, with detail near Gustavus only"})
        text = base64.b64encode(small.read_bytes()).decode()
    (MAP / "preview.js").write_text(f"window.PREVIEW_MAP = '{text}';\n", newline="\n")
    print(f"{version}: {len(hashes)} pieces, {head['total_bytes']/1e6:.0f} MB; preview {len(text)/1e6:.1f} MB")
    old = [p.name for p in MAP.iterdir() if p.is_dir() and p.name != version]
    if old:
        print("Older maps that can be deleted:", ", ".join(old))


if __name__ == "__main__":
    main()
