#!/usr/bin/env python3
"""Download finished sonar grids that BlueTopo leaves out or marks as interpolated.

    python tools/extra_sonar/2_fetch_grids.py build
"""
import io
import sys
import tarfile
import zipfile
from pathlib import Path

import requests

GLACIER_BAY = "https://pubs.usgs.gov/of/2002/0391/data/bathygrd.tgz"
GRAVES_HARBOR = ("https://data.ngdc.noaa.gov/platforms/ocean/nos/coast/H14001-H16000/H14230/BAG/"
                 "H14230_MB_VR_MLLW_1of1.bag")


def fetch(url, path):
    if path.exists():
        print("have", path.name)
        return
    tmp = path.with_name(path.name + ".part")
    with requests.get(url, stream=True, timeout=60) as r:
        r.raise_for_status()
        with tmp.open("wb") as f:
            for block in r.iter_content(1 << 20):
                f.write(block)
    tmp.replace(path)
    print("ok", path.name, round(path.stat().st_size / 1e6), "MB")


def main():
    out = Path(sys.argv[1]) / "extra"
    out.mkdir(parents=True, exist_ok=True)
    fetch(GLACIER_BAY, out / "bathygrd.tgz")
    # Despite its name this is a zip file with a tar file inside
    with zipfile.ZipFile(out / "bathygrd.tgz") as z:
        with tarfile.open(fileobj=io.BytesIO(z.read("bathygrd.tar"))) as t:
            t.extractall(out, filter="data")
    fetch(GRAVES_HARBOR, out / "H14230.bag")


if __name__ == "__main__":
    main()
