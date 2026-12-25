#!/usr/bin/env python3
"""Download NOAA BlueTopo tiles listed in a tile table, in parallel, with checksums.

    python tools/fetch_bluetopo.py TILES.txt build/bluetopo

TILES.txt has one tile per line:
    name west south east north geotiff_url rat_url geotiff_sha256
(coordinates are WGS84 degrees; the table comes from NOAA's BlueTopo tile scheme).

A file is only given its final name after its SHA-256 matches NOAA's, so an
interrupted run can simply be restarted and never leaves a truncated tile that
looks complete.
"""
import concurrent.futures as cf
import hashlib
import sys
import time
from pathlib import Path

import requests

WORKERS = 12        # polite for S3, and enough to saturate a home connection


def get_tile(row, out):
    name, url, rat_url, sha = row[0], row[5], row[6], row[7]
    tif, rat = out / f"{name}.tiff", out / f"{name}.tiff.aux.xml"
    for attempt in range(4):
        try:
            if not rat.exists():
                r = requests.get(rat_url, timeout=60)
                r.raise_for_status()
                rat.write_bytes(r.content)
            if tif.exists():
                return name, "present", 0
            part, h, n = tif.with_suffix(".part"), hashlib.sha256(), 0
            with requests.get(url, stream=True, timeout=60) as r:
                r.raise_for_status()
                with part.open("wb") as f:
                    for chunk in r.iter_content(1 << 20):
                        f.write(chunk)
                        h.update(chunk)
                        n += len(chunk)
            if h.hexdigest() != sha:
                raise ValueError("checksum mismatch")
            part.replace(tif)
            return name, "ok", n
        except (requests.RequestException, ValueError, OSError) as e:
            err = e
            time.sleep(2 * (attempt + 1))
    return name, f"FAILED: {err}", 0


def main():
    table, out = Path(sys.argv[1]), Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    rows = [ln.split() for ln in table.read_text().splitlines() if ln.strip()]
    t0, total, failed = time.time(), 0, []
    with cf.ThreadPoolExecutor(WORKERS) as ex:
        for i, (name, status, n) in enumerate(ex.map(lambda r: get_tile(r, out), rows), 1):
            total += n
            if status.startswith("FAILED"):
                failed.append(name)
                print(name, status, flush=True)
            if i % 50 == 0:
                print(f"{i}/{len(rows)}  {total/1e9:.2f} GB  {time.time()-t0:.0f} s", flush=True)
    print(f"DONE {len(rows)-len(failed)}/{len(rows)} tiles, {total/1e9:.2f} GB, "
          f"{time.time()-t0:.0f} s, failed: {failed or 'none'}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
